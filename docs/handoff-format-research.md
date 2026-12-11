# context-checkpoint: handoff format research (single file vs folder)

Research date: 2026-12-11. Sources: code.claude.com docs, platform.claude.com docs, anthropic.com/engineering. Everything below is cited to a page I fetched today. Lines marked **(inference)** are my reasoning, not an Anthropic statement. "Not found" means I did not find it in the pages listed.

## Summary

1. **Anthropic's own pattern is "small always-loaded index, details on demand".** Auto memory loads only the first 200 lines / 25KB of `MEMORY.md` (an index) and reads topic files on demand. The memory tool and the long-running-agent harness use the same shape: a progress log plus a checklist, read at the start of each session.
2. **A folder is justified only if the always-read part stays tiny.** Today's `HANDOFF.md` (<=80 lines, about 1k tokens) is already near that budget. Splitting it into 4-5 files that Claude must all read costs more tokens (one tool round-trip per file) and adds more places for stale facts. A folder wins only when most files are *not* read at resume.
3. **Recommended: a hybrid "one hot file + cold files" folder.** `STATE.md` (hot, replace-not-append, <=60 lines) is the only file Claude reads by default. `decisions.md`, `tasks.json`, and `auto-snapshot.md` are cold: read only when the hot file points at them.
4. **Do not name it `resume`.** `/resume` is a built-in command (resume a past conversation). Use `.checkpoint/` or `handoff/`, not `resume/`.
5. **Default to gitignored.** A handoff is session state, not project config. `.claude/` has no documented special handling for arbitrary extra files that I could find, but its documented convention is "commit most of it", which is the wrong default for volatile notes.
6. **Keep `HANDOFF.md` working.** `handoff_path` that points at a file keeps today's single-file behavior. A path that is a directory (or ends in `/`) switches to folder mode.

---

## Recommendation for this plugin

### Proposed layout (folder mode, `handoff_path` = `.checkpoint/`)

| File | Written by | Purpose | Size budget | Read at resume? |
|---|---|---|---|---|
| `STATE.md` | skill, **full rewrite** each checkpoint | Status, current task, next steps (ordered), blockers, pointers to the other files | <=60 lines, ~700-900 tokens | Yes (the only default read) |
| `decisions.md` | skill, **append one bullet** (Edit/insert) | Decisions + the reason + rejected alternatives; one line each, dated | cap ~40 lines, then archive | No, on demand |
| `tasks.json` | skill, **edit status fields only** | Optional checklist: `{id, title, status: todo/doing/done/blocked, notes}`. Skill only flips `status`, like the harness's `passes` field | ~20 items max | Only if STATE.md says "see tasks.json" |
| `auto-snapshot.md` | **SessionEnd hook only**, overwritten each time | Last requests, files edited, commands, git state (today an appended section) | <=4,000 chars (current `SECTION_MAX_CHARS`) | After /clear, via pointer, when work continues |
| `archive/YYYY-MM-DD.md` | skill, when `decisions.md` or `tasks.json` overflows | Finished tasks and superseded decisions | unbounded, never read by default | No |

Why this split:
- **Separating the hook's output from the skill's file removes a read-modify-write step** in the hook and removes the case where a mechanical snapshot contradicts the hand-written state **(inference)**. The hook then owns exactly one file and overwrites it; no "append forever" problem.
- `tasks.json` is optional. For short sessions it is pure overhead. Only create it when the work has 3+ separate deliverables.

### What the hook injects

Keep what the plugin does today; it already matches Anthropic's guidance (see Q3):

- `SessionStart` source `compact`: inject the **'Current task' part of `STATE.md`** (about 300 tokens), since compaction means "same work, continue".
- `SessionStart` source `clear`: inject **a pointer only** (about 60 tokens): path of `STATE.md`, "read it if the request continues earlier work, ignore otherwise".
- Never inject `decisions.md`, `tasks.json`, or the archive. Keep injected text under the existing 4,000-char budget (the hard cap is 10,000 characters).
- Optionally add a **one-line index** to the pointer: `STATE.md (read), decisions.md (N entries), tasks.json (X/Y done), auto-snapshot.md (from last /clear)`. About 40 tokens, and Claude then knows what exists without a directory listing.

### What the skill rewrites vs edits

- `STATE.md`: **Write (full replace).** It is short, so the output cost is small and replacing guarantees no contradictions or leftovers.
- `decisions.md`, `tasks.json`: **Edit / append a line**, never re-emit the whole file. Cost is proportional to the change **(inference: Edit sends only the changed text; Write sends the whole file. I found no docs page that quantifies this, but the memory tool docs show the same split of `create` vs `str_replace`/`insert`)**.
- First checkpoint of a session: skip files that would be empty. Do not create `tasks.json` or `decisions.md` with placeholder text.
- Rule of thumb for the skill: if nothing changed in a cold file, **do not touch it**. A checkpoint that writes only `STATE.md` is the common case and the cheapest.

### Migration and backward compatibility

- `handoff_path` default stays `HANDOFF.md`. If it names a file: single-file mode, today's behavior. If it names a directory (trailing slash, or an existing directory): folder mode.
- On first run in folder mode: if `HANDOFF.md` exists at the project root and `STATE.md` does not, the skill reads `HANDOFF.md`, writes `STATE.md` from it, and leaves a one-line `HANDOFF.md` stub ("moved to .checkpoint/STATE.md") instead of deleting it, so old habits like "read HANDOFF.md" still lead somewhere.
- The SessionEnd hook's guard "only in projects that already have a handoff file" must check for the directory *or* the file.
- Evals: the existing graders look for `HANDOFF.md`; they need a folder-mode variant, otherwise folder mode is untested.
- README: tell users to add `.checkpoint/` to `.gitignore`. The plugin must never edit `.gitignore` itself.

### Decision rule (when to use which)

- Sessions that finish one task: **single file** (default). Fewer tokens, fewer files.
- Multi-day or multi-deliverable work spanning many /clear cycles: **folder**.
- If the folder is wanted only to look "more professional": that is not a token or quality argument. The Anthropic sources push the other way: keep what is loaded small and avoid duplicated, stale facts (Q2, Q5).

---

## Findings

### Q1. What Anthropic recommends for carrying state across context resets

- **Progress file + feature list + git.** The harness post says the initializer writes "a claude-progress.txt file that keeps a log of what agents have done"; continuity comes from "the claude-progress.txt file alongside the git history". Each coding session runs `pwd`, reads git logs and progress files, then the feature list, and picks the highest-priority unfinished feature. Agents commit with descriptive messages so they can revert and recover. https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents
- **Feature list as JSON.** Features start "marked as 'failing'" and the coding agent may only change a `passes` field. The authors chose JSON because "the model is less likely to inappropriately change or overwrite JSON files compared to Markdown files." Same URL.
- **Structured note-taking and just-in-time retrieval.** "Structured note-taking" is "a technique where the agent regularly writes notes persisted to memory outside of the context window", read back later; a `NOTES.md` is the example. Agents keep "lightweight references, such as file paths" and load data at runtime, which enables progressive disclosure. The post also notes that recall decreases as context fills (context rot). https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents
- **Memory tool (API).** A client-side `/memories` directory with `view/create/str_replace/insert/delete/rename`. "Rather than loading all relevant information up front, an agent records what it learns in memory files and reads them back on demand." The auto-added system prompt says "ASSUME INTERRUPTION: Your context window might be reset at any moment." https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool
- **Multisession pattern in the memory tool docs** is the closest official match to this plugin: an initializer session sets up "a progress log", "a feature checklist", and a startup-script reference; each new session reads them; "Before a session ends, it updates the progress log with what was completed and what remains." Rule: one feature at a time, mark complete only after end-to-end verification. Same memory-tool URL.
- **Compaction and memory together.** "compaction keeps the active context small ... and memory preserves the information that must survive summarization." Same URL. Compaction overview: https://platform.claude.com/docs/en/build-with-claude/compaction
- **Claude Code mechanisms.** `/compact [instructions]` takes focus instructions; a "Compact Instructions" section in CLAUDE.md also steers what is preserved; the summary "keeps your requests and key code snippets, but detailed instructions from early in the conversation may be lost. Put persistent rules in CLAUDE.md." https://code.claude.com/docs/en/how-claude-code-works and https://code.claude.com/docs/en/commands
- **What compaction reloads from disk:** project-root CLAUDE.md, unscoped rules, auto memory, skill descriptions. **What it only summarizes:** context hooks added earlier, path-scoped rules and nested CLAUDE.md loaded mid-session. SessionStart hooks matching source `compact` run again and their output is added. https://code.claude.com/docs/en/context-window (section "What survives compaction")
- **Auto memory.** Claude writes its own notes to `~/.claude/projects/<project>/memory/`. `MEMORY.md` is an index; the first 200 lines or 25KB load at start; "Claude Code doesn't load topic files ... at startup. Claude reads them on demand." Memory files are excluded from the retention sweep. https://code.claude.com/docs/en/memory (Auto memory)
- **Current official framing:** running out of context is rare; "`/clear` between tasks is still worth doing, because a focused context gets you better answers and costs less." https://code.claude.com/docs/en/best-practices

### Q2. Single file vs folder

**Token cost at resume**
- Loaded eagerly in Claude Code: CLAUDE.md, auto-memory `MEMORY.md` (<=200 lines/25KB), skill descriptions, MCP tool names. https://code.claude.com/docs/en/context-window. Files in a handoff folder are **not** auto-loaded by anything; they cost tokens only when Claude reads them or a hook injects them **(inference from the load tables; I found no rule that loads arbitrary files)**.
- Each on-demand read is a tool call: the call, the result (the memory tool format adds a line number and a tab per line), and another model turn. Five 20-line files cost more than one 100-line file **(inference)**. A folder only saves tokens when some files are skipped.
- Imports do not help: "Imports help you organize a long file but don't reduce its context cost, because imported files load together with the CLAUDE.md that imports them." https://code.claude.com/docs/en/memory (Size). Do not use `@imports` to build a folder view.
- Path-scoped rules are the only built-in "load only when relevant" mechanism. They do not suit handoff state (keyed to file paths; compaction summarizes them away). https://code.claude.com/docs/en/context-window

**Quality: focus, staleness, contradictions**
- On instruction files: "target under 200 lines per CLAUDE.md file. Longer files consume more context and reduce adherence." And: "if two instructions contradict each other, Claude may pick one arbitrarily." https://code.claude.com/docs/en/memory (Size, Consistency). This is about CLAUDE.md, not handoff notes; applying it here is **inference**, but the mechanism is the same.
- More files means more places for the same fact to drift (status in one file, next steps in another). One hot file that is fully rewritten each time cannot contradict itself across files **(inference)**.
- The context-engineering post's emphasis on a small set of high-signal tokens supports a short hot file. Same post as Q1.

**Write cost at checkpoint time**
- The memory tool separates `create` (whole file) from `str_replace` (changed text) and `insert` (one line). https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool
- Not found: an Anthropic page with token numbers for Claude Code's Edit vs Write. **Inference:** output tokens are the expensive ones; a 60-line Write is roughly 800 output tokens, so a full rewrite of a *small* hot file is cheap. Edit pays off for files that grow (decisions, tasks). A big single file (200+ lines) rewritten every checkpoint is the real cost problem, which is the argument for splitting out the growing parts.
- Memory tool guidance against clutter: "always try to keep its content up-to-date, coherent and organized. You can rename or delete files that are no longer relevant. Do not create new files unless necessary." Same URL. That last sentence argues against a fixed multi-file scaffold created up front.

**Structured (JSON/checklist) vs prose**
- One primary-source data point: the harness post's JSON feature list, chosen because the model is "less likely to inappropriately change or overwrite JSON files compared to Markdown files". It is a design choice by the authors, not a benchmark. Not found: any controlled comparison of JSON vs prose for resume quality.
- Practical reading (**inference**): JSON/checklist for status that gets flipped (done/not done), where the schema stops history being rewritten. Short prose for why (decisions, blockers). Do not make the hot file JSON; the human who runs /clear should be able to read it.

### Q3. Load at start vs on demand; SessionStart injection; size limits

- `SessionStart` matchers: `startup`, `resume`, `clear`, `compact`, `fork`. `additionalContext` is wrapped in a system reminder and inserted "at the start of the conversation, before the first prompt". Hooks run again on resume. https://code.claude.com/docs/en/hooks
- **Limit:** a hook's `additionalContext`, `systemMessage`, `initialUserMessage`, and plain stdout "are capped at 10,000 characters"; on overflow the output is saved to a file and replaced by the path plus a preview of the first 2,000 characters; the cap cannot be raised. Same URL. The current code stays far under it (4,000-char budget).
- Plain stdout from SessionStart is also added as context (same page). Exit code 2 does not block a session start.
- So yes, a SessionStart hook can inject a small index cheaply. The cost recurs: injected text stays in the conversation for the rest of the session, so ~60 tokens (pointer) vs ~300 (section) vs ~1k (whole file) matters **(inference)**. The plugin's current split (pointer on `clear`, section on `compact`) is the right trade.
- CLAUDE.md under 200 lines; auto memory index first 200 lines/25KB. After compaction a skill body is re-attached only up to 5,000 tokens (25,000 total), per docs/packaging-research.md citing https://code.claude.com/docs/en/skills. Put the critical steps at the top of `SKILL.md`.
- Writing the state into CLAUDE.md or auto memory instead is not recommended **(inference)**: CLAUDE.md loads in every session including unrelated ones, the opposite of the pointer-only design; auto memory lives outside the repo and Claude decides what it holds.

### Q4. Naming and `.claude/` behavior

- `/resume [session]` is built-in: "Resume a conversation by ID or name, or open the session picker." `/clear` says "Resume the previous conversation with `/resume`." https://code.claude.com/docs/en/commands. A folder or skill called `resume` would confuse docs, prompts, and users.
- Candidate names: `.checkpoint/` (matches the plugin name; dot-folder keeps the repo root clean), `handoff/` (matches the existing term, visible), `.handoff/`. Avoid `resume`, `memory` (collides with auto memory and `/memory`), `notes`.
- `.claude/` is documented as configuration (settings, rules, skills, agents). The reference table marks most files "commit" and `settings.local.json` as personal. https://code.claude.com/docs/en/claude-directory. The page lists no behavior for arbitrary extra files there (**not found**, so I cannot confirm there is none; permission prompts for writes under `.claude/` are not covered in the pages I read).
- Files under `.claude/rules/*.md` **are** auto-loaded at session start unless they have `paths:` frontmatter (same page). **Never put handoff files under `.claude/rules/`.**
- Commit or ignore: handoff state is per-person and stale within hours, so gitignore it **(inference)**. The analogous per-person file, `CLAUDE.local.md`, is documented as "add to `.gitignore`". https://code.claude.com/docs/en/memory. For shared state, a committed `STATE.md` gives the harness post's "progress file alongside git history", at the price of noisy diffs and merge conflicts.
- Worktrees: the docs say a gitignored `CLAUDE.local.md` exists only in the worktree where it was created (same page). A gitignored `.checkpoint/` behaves the same **(inference)**.

### Q5. Staleness and growth

- **Replace, not append** for anything read by default: the hot file is fully rewritten each checkpoint (SKILL.md already says "Rewrite, don't append").
- **Overwrite mechanical output** (`auto-snapshot.md`) rather than appending sections.
- **Archive instead of grow:** when `decisions.md` or `tasks.json` passes its cap, move finished items to `archive/<date>.md`. The memory tool docs recommend capping file sizes, paging with `view_range`, and "Periodically delete memory files that haven't been accessed in a long time." https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool
- **Date and verify:** the hook already says the note "may be older than the summary: trust the more recent source, and re-check live state". That fits the harness post, where each session re-reads git logs instead of trusting notes alone. Add `Last updated: <time> @ <git short sha>` to `STATE.md` so staleness is visible **(inference)**.
- **Optional expiry:** ignore (not delete) a `STATE.md` older than N days when injecting after `clear`. Anthropic's own sweep deletes transcripts after `cleanupPeriodDays` (default 30) but excludes auto-memory files. https://code.claude.com/docs/en/claude-directory (Cleaned up automatically)

---

## Open questions

1. **Measure, don't guess.** Run the existing evals on three variants (single file, hot+cold folder, 5-file folder): tokens to resume, and whether the next session recovers decisions and next steps. This uses the owner's Pro usage, so Haiku first, with a cap.
2. **Do writes under `.claude/` trigger permission prompts** in auto or default mode? Not covered in the pages I read. If yes, a root-level `.checkpoint/` is safer.
3. **Edit vs Write token cost in Claude Code:** no primary figure found. One measured test would settle it: checkpoint twice on a 60-line file via Write vs Edit and compare output tokens in the transcript.
4. **Does `tasks.json` earn its place?** The harness uses it for long autonomous runs with many features. For human-in-the-loop sessions a checkbox list inside `STATE.md` may be enough. Decide after question 1.
5. **Config shape:** `handoff_path` is a plain string today. A second option (`handoff_layout: single|folder`) avoids inferring the mode from a trailing slash.
6. **Windows:** confirm directory creation and a dot-folder name behave under Git Bash and PowerShell hooks (the plugin targets Windows).
