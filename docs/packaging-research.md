# context-checkpoint: packaging and upgrade research

Research date: 2026-12-11. Sources: code.claude.com docs, platform.claude.com, anthropic.com/engineering, agentskills.io, github.com/anthropics, and the source/README of community projects. Star counts come from the GitHub REST API on 2026-12-11. "Not documented" means I found nothing in the pages listed, not that the feature cannot exist.

## Summary

1. **Ship it as a Claude Code plugin** (`.claude-plugin/plugin.json` + `hooks/hooks.json` + `skills/`) from a GitHub repo that also holds a `.claude-plugin/marketplace.json`. A standalone skill cannot carry an always-on trigger: skill-frontmatter hooks only run after the skill has been invoked.
2. **Hooks get no context-usage field.** The status line gets `context_window.*` (official). Mods get `$.session.usage()` (official, typed). Our current method, parsing the transcript JSONL, is undocumented. Keep it as the settings-hook path, but read the window from config instead of hard-coding 400k.
3. **Mods (v2.1.287+) can do what we assumed was impossible.** They can read context %, call `$.session.compact({instructions})`, and run slash commands. Two community mods already auto-handoff and `/clear`. That changes how we should describe the project.
4. **Real bug:** `PostToolUse` also fires inside subagents, and there `additionalContext` goes to the subagent. The checkpoint can fire in a subagent, disarm, and the main thread never sees it. Skip events that have `agent_id`.
5. **Runtime:** Claude Code does not bundle Node or Python. On Windows the hook shell is Git Bash, or PowerShell if Git Bash is missing. The most portable choice is an exec-form hook (`"command": "node", "args": [...]`), because it uses one executable name on every OS and no shell. The only option with zero dependencies is a mod.
6. **Anthropic's current guidance:** "running out" of context is rare now (1M windows, auto-compact near 400K). So pitch the plugin as cost + focus (`/clear` between tasks is free and gives better answers), not as overflow protection.
7. **The field is crowded:** status-line HUDs (29k★), manual handoff skills, and auto-handoff mods (~135★). There is a narrow gap for a light, Windows-safe, human-in-the-loop "early checkpoint + in-repo HANDOFF + clear/compact/wait advice" plugin with evals.

---

## Q1. Packaging and distribution

**Plugin layout** (https://code.claude.com/docs/en/plugins/manifest-reference.md, "Standard layout")
- `.claude-plugin/plugin.json` is optional, and `name` is its only required key. Everything else goes at the plugin root (`skills/`, `hooks/hooks.json`, `scripts/`), not inside `.claude-plugin/`.
- Useful fields: `name` (kebab-case, permanent), `displayName`, `version`, `description`, `author{name}`, `homepage`, `repository`, `license` (SPDX), `keywords`, `engines: {"claude-code": ">=x"}` (needs v2.1.323+; versions v2.0.15–v2.1.75 *reject* a manifest that has it), and `userConfig`.
- Name rules: names starting with `claude-`, `anthropic-`, or `cc-plugin-` are errors, and `claude` as a whole word is a warning. `context-checkpoint` is fine.
- `hooks/hooks.json` wraps the event map in a top-level `"hooks"` key. A file without the wrapper fails to load. A manifest `hooks` key *merges* with `hooks/hooks.json`.
- A `CLAUDE.md` at the plugin root is **not** loaded. Instructions must live in a skill (https://code.claude.com/docs/en/plugins/components.md).
- Plugin skills are namespaced as `/<plugin>:<skill-dir>`, so ours would be `/context-checkpoint:context-checkpoint`. The hook text must use that full name (components.md).
- `bin/` executables go on PATH, but claude.ai/Cowork refuse plugins that have a top-level `bin/` (components.md).

**Path variables** (manifest-reference.md, "Environment variables")
- `${CLAUDE_PLUGIN_ROOT}` is the installed version's directory. It **changes on every update, so don't write state there**. `${CLAUDE_PLUGIN_DATA}` (`~/.claude/plugins/data/<id>/`) survives updates and is deleted on uninstall. Hook processes also receive `CLAUDE_PROJECT_DIR` and `CLAUDE_PLUGIN_OPTION_<KEY>`.
- On Windows, substituted paths use forward slashes, except in exec-form hooks and PowerShell hooks, which keep backslashes.

**userConfig** (manifest-reference.md, "User configuration")
- Declares typed options (`string|number|boolean|directory|file`, `default`, `min/max`, `options`). Claude Code prompts for them on install, and they appear in `/config` (v2.1.269+). They reach hooks as `CLAUDE_PLUGIN_OPTION_<KEY>`. This replaces our `CHECKPOINT_*` env vars.

**Merging hooks** (https://code.claude.com/docs/en/hooks.md)
- "Hook entries merge across settings levels rather than replacing each other." A handler defined in more than one *settings file* runs once, but "A plugin's or skill's copy of the same handler stays separate." Users who keep our current `settings.local.json` hooks **and** install the plugin would get two checkpoints.
- If two enabled plugins share a manifest name, only one registers its `hooks/hooks.json` (https://code.claude.com/docs/en/plugins/loading.md).
- Plugin hooks fire from session load, not only when a skill is used (components.md).

**Marketplace** (https://code.claude.com/docs/en/plugins/create-marketplace.md, https://code.claude.com/docs/en/plugins/publish.md)
- `.claude-plugin/marketplace.json` requires `name`, `owner{name}`, and `plugins[]`, where each entry needs `name` and `source`. For a single-plugin repo, use `{"name": "context-checkpoint", "source": "./"}` and give the entry the same name as `plugin.json`.
- User flow: `claude plugin marketplace add <owner>/<repo>`, then `claude plugin install context-checkpoint@<marketplace>`. In a session: `/plugin install context-checkpoint --marketplace <owner>/<repo>` (v2.1.275+).
- Third-party marketplaces have auto-update **off by default**. Users run `claude plugin update` (https://code.claude.com/docs/en/plugins/loading.md, "When auto-update runs").
- Anthropic's directory: submit from claude.ai/directory/manage (paid plan). `claude-plugins-official` does not take submissions through the portal (publish.md).
- Repo sharing: a project can list the plugin in `.claude/settings.json` `enabledPlugins` + `extraKnownMarketplaces`, gated by workspace trust (loading.md).

**Versioning** (loading.md, "How Claude Code computes the version")
- Order: manifest `version` → marketplace entry `version` → commit SHA (12 chars) for git sources. If `version` is pinned and not bumped, users stay on the old copy ("already at the latest version"). Either bump `version` on every release or omit it.
- `claude plugin tag` creates `{name}--v{version}` tags. `claude plugin validate --strict` belongs in CI (publish.md).

**Agent Skills spec + Anthropic authoring guidance**
- Spec (https://agentskills.io/specification): `name` is 1–64 chars, lowercase/digits/hyphens, no leading, trailing, or double hyphens, and **must match the directory name**. `description` is 1–1024 chars and says what + when. Optional: `license`, `compatibility` (≤500), `metadata`, `allowed-tools` (experimental). Body under 500 lines / <5000 tokens. `scripts/`, `references/`, `assets/` one level deep. Validator: `skills-ref validate`.
- Claude Code extras (https://code.claude.com/docs/en/skills.md): `when_to_use`, `disable-model-invocation`, `user-invocable`, `allowed-tools`, `hooks`, `paths`, `context: fork`, and others. `description` + `when_to_use` are truncated at **1,536 chars** in the listing. Substitutions include `${CLAUDE_SKILL_DIR}`, `${CLAUDE_SESSION_ID}`, `${CLAUDE_PROJECT_DIR}`, and `${CLAUDE_PLUGIN_ROOT}` (plugin only). After compaction, the most recent invocation of each skill is re-attached, but **only its first 5,000 tokens**, with 25,000 total across skills. So put the critical steps at the top.
- Best practices (https://platform.claude.com/docs/en/agents-and-tools/agent-skills/best-practices): "Only add context Claude doesn't already have". Write the description in **third person** with key trigger terms. Use checklists for multi-step workflows. Use feedback loops ("validator → fix → repeat"). Use forward slashes. Avoid time-sensitive text. Scripts should "solve, don't punt". Build evals first (3 scenarios, baseline without the skill). Test on Haiku/Sonnet/Opus.

**Can a standalone skill ship hooks?** Partly. The `hooks` frontmatter field exists, but skill hooks "don't run before the skill is invoked" and are removed on `/clear` or `/resume` (hooks.md, skill hooks). Under managed `strictPluginOnlyCustomization`, a non-plugin skill with hooks loses its pre-approvals, and the docs say to move it into a plugin (skills.md). **So the context trigger needs a plugin (or manual settings edits).** A plugin folder dropped into `~/.claude/skills/` loads as `<name>@skills-dir` (loading.md). That is an install path that needs no marketplace.

## Q2. Robust context measurement

**What is officially exposed**
| Surface | Fields | Source |
|---|---|---|
| statusLine stdin | `context_window.total_input_tokens` (input + cache read + cache write, from the last response), `context_window_size`, `used_percentage`, `remaining_percentage`, `current_usage{...}`, `exceeds_200k_tokens` (fixed 200k, "regardless of actual context window size"), `model.id`, `session_id`, `transcript_path` | https://code.claude.com/docs/en/statusline.md |
| Mods | `$.session.usage()` → `context.tokens`, `context.window`, `context.percent` (the same numbers as the status line). The plain call "costs nothing". | https://code.claude.com/docs/en/plugins/mods/api.md; `SessionContextUsage` in https://github.com/anthropics/claude-code/blob/main/mods/types/claude-code.d.ts |
| Hook stdin (all events) | `session_id`, `transcript_path`, `cwd`, `permission_mode`, `effort`, `hook_event_name`, plus `agent_id`/`agent_type` inside subagents. **No token or context field.** | hooks.md, "Common input fields" |
| SessionStart only | `model` ("can be omitted… check for the field"). On `resume`/`fork`: `context_tokens` (v2.1.251+) | hooks.md |
| PostCompact | `compact_summary` | hooks.md |

- Semantics changed at v2.1.336: `used_percentage` is now relative to the **auto-compact window** (it used to be relative to `context_window_size`). For the full window, compute `total_input_tokens*100/context_window_size` (statusline.md). Percentages are therefore version-sensitive. Raw token counts are not.
- `current_usage` is `null` before the first response and null or zero right after `/compact` (statusline.md). Our hook must treat 0 as "unknown", not "re-arm".

**Window per model** (https://code.claude.com/docs/en/model-config.md)
- Fable, Sonnet 5+, Haiku 5.5, and Opus 4.7+ have a native 1M window. By default (`auto`) they compact **near 400K, "at about 367K tokens"**. Opus 4.6 and Sonnet 4.6 reach 1M only with the `[1m]` suffix, and otherwise compact at the 200K boundary. `CLAUDE_CODE_DISABLE_1M_CONTEXT=1` forces 200K.
- The auto-compact window can be set by `/autocompact <n>` (saved under `modelSettings.<model>.autoCompactWindow`), the `autoCompactWindow` setting, `--autocompact`, or the `CLAUDE_CODE_AUTO_COMPACT_WINDOW` env var (the env var wins). The window is capped at the model's context window. Unknown model IDs: `CLAUDE_CODE_MAX_CONTEXT_TOKENS`.
- Exceptions where `auto` runs past 400K: a system prompt + tools larger than about 180K, resuming past 400K, scheduled tasks, and Claude Code older than v2.1.334 (model-config.md).
- So our default of 400k matches `auto` on current models. For users on 200K models, our 30%-of-400k = 120k is really 60% of their window.

**Status line → file bridge.** Technically possible: the script runs on each assistant message, debounced 300 ms (statusline.md). But `statusLine` is one user-level setting. I found no doc showing that a plugin can set it, so it would collide with users' existing HUDs (claude-hud, ccstatusline). Not recommended as the primary path.

**Ranking (most → least robust)**
1. **Mod with `$.session.usage()`**: documented and typed, includes the window, runs in-process with no file races. Costs: v2.1.287+, JavaScript, an organization can block user mods (https://code.claude.com/docs/en/plugins/mods/overview.md), and community authors still call mods "early access" (ctx-handoff-mod README).
2. **Settings hook + transcript tail** (what we have): works on any version that has hooks, but the JSONL format is undocumented. Harden it: get the window from env/settings (above), and fall back to silence on parse failure.
3. **Status line bridge**: official numbers, but collides with user status lines.

## Q3. Anthropic context-engineering guidance → rules for the skill

Sources: https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents (E), https://code.claude.com/docs/en/best-practices.md (BP), https://code.claude.com/docs/en/costs.md (C), https://code.claude.com/docs/en/context-window.md (CW).

- **Context rot:** "the model's ability to accurately recall information from that context decreases" as it fills. Goal: "the smallest set of high-signal tokens" (E).
- **What a compaction or handoff keeps:** "architectural decisions, unresolved bugs, and implementation details". It discards "redundant tool outputs". Tune for recall first, then precision (E).
- **Structured note-taking:** the agent "regularly writes notes persisted to memory outside of the context window" (to-do lists, NOTES.md). After a reset, "the agent reads its own notes and continues" (E). This is exactly what HANDOFF.md does.
- **Just-in-time context:** keep "lightweight identifiers" such as paths and load them later (E). For the handoff: reference files, commits, and specs by path, and don't paste them.
- **/clear vs /compact (BP, C):**
  - `/clear` between unrelated tasks: "It costs nothing". Stale context "wastes tokens on every subsequent message". Use `/clear <name>` or `/rename` to find the session later, and `/resume` to return.
  - `/compact <focus>` when you need continuity. But "On a long session `/compact` is itself a big request… even more so once the cache has expired" (BP). "When you want a fresh start instead of continuity, `/clear` costs nothing" (C).
  - After **two failed corrections**, `/clear` and write a better prompt (BP).
  - `/rewind` → "Summarize from here" when only part of the conversation is stale (CW).
  - Prompt cache lasts about **1 h on a subscription, 5 min on API key, cloud, or usage credits**. "On the one-hour cache, a session past about 200K tokens that sits idle is compacted shortly before the cache expires" (BP). Rule: if the user is stepping away longer than the TTL, write the handoff and `/clear`.
  - The old advice "manage [context] aggressively" is listed under "What you can stop doing". `/clear` "is still worth doing, because a focused context gets you better answers and costs less" (BP). → Pitch the plugin as focus + cost.
- **What survives compaction (CW):** project-root CLAUDE.md, auto memory, and the plan are reloaded. Up to 5 recently edited files come back. Context added by hooks is summarized away. SessionStart hooks matching `compact` run again and their output is re-added. → Our SessionStart(`compact|clear`) hook is the documented pattern. It could inject the *content* of "Current task" (cap of 10,000 chars per hook output, hooks.md) instead of only pointing at the file.
- **Steer compaction (C, hooks.md):** a `# Compact instructions` section in CLAUDE.md, or a **PreCompact** hook whose stdout "becomes instructions for the compaction summary" (matchers `manual`/`auto`). → Add a PreCompact hook: "preserve HANDOFF 'Current task' next steps, open questions, failed approaches".

Concrete rules to put in SKILL.md (each is traceable to a source above):
1. Finish the current small step. Never leave a half-edited file (existing).
2. Rewrite, don't append. Keep it short (E: smallest high-signal set).
3. Required sections: goal, done (with verified vs unverified), **decisions taken**, **unresolved bugs / failed approaches**, exact next steps, open questions, resume commands (E).
4. Reference artifacts by path, commit, or URL instead of copying them (E, just-in-time).
5. Start with a timestamp, and tell the next session to re-check live state (branches, running jobs) before acting. (Community pattern: mattpocock `handoff` skill. Not from an Anthropic source.)
6. Never put secrets in HANDOFF.md (same community skill; also normal hygiene).
7. Advice table: task done or clean boundary → handoff + `/clear` (free). Mid-debug with live state you can't write down → `/compact <focus>`. One or two short steps left → finish, then `/clear`. Stepping away longer than the cache TTL → `/clear`. Two failed corrections → `/clear` + a better prompt (BP, C).
8. Put the workflow at the top of SKILL.md (the 5,000-token re-attach cap after compaction, skills.md).

## Q4. Community projects (stars as of 2026-12-11, GitHub API)

| Project | ★ | License | What it does | Difference from ours |
|---|---|---|---|---|
| https://github.com/jarrodwatts/claude-hud | 29,372 | MIT | Plugin/status line HUD: context usage, tools, agents, todos | Display only. No handoff, no prompt to act |
| https://github.com/sirmalloc/ccstatusline | 13,770 | MIT | Customizable status line (context %, etc.) | Display only |
| https://github.com/ccusage/ccusage | 19,826 | MIT | CLI cost/token reports from local logs | After-the-fact analytics, not in-session |
| https://github.com/mattpocock/skills (`productivity/handoff`, `in-progress/claude-handoff`) | 344,472 (whole repo) | MIT | Manual `/handoff` skill (`disable-model-invocation: true`) that writes the doc to the OS temp dir. Variant spawns `claude --bg` | Manual and no trigger. Writes to tmp, not the repo |
| https://github.com/parcadei/Continuous-Claude-v3 | 3,958 | MIT | Large system: ledgers, YAML handoffs, PreCompact auto-save, MCP, agents | Heavyweight. Ours is one hook + one skill |
| https://github.com/cablate/ctx-handoff-mod | 136 | MIT | **Mod**: optional auto-handoff to a fresh conversation (default threshold 600k), cache keep-alive, project notes | Automatic and mod-based. Says it is experimental. Late threshold |
| https://github.com/alexknowshtml/claude-auto-handoff | 133 | MIT | **Mod**: at 160k, Haiku writes a brief, runs `/clear`, and seeds the new session. Blocks tools past the threshold | Fully automatic. Windows partial (viewer needs POSIX). Brief kept in `~/.claude/state` |
| https://github.com/REMvisual/claude-handoff | 92 | MIT | Handoff skills + a `/compact-handoff` mod | Manual skills plus a mod |
| https://github.com/fomyio/claude-context-monitor | 23 | MIT | Plugin (Node ≥18): warnings at 70/85/95%, "semantic score", carry-forward memory in compact instructions | macOS/Linux only. Warns, but doesn't write an in-repo handoff |

Mods are an official feature: https://code.claude.com/docs/en/plugins/mods/overview.md. Anthropic's sample `token-weather` mod shows context % via `$.session.usage()` (https://github.com/anthropics/claude-code-playground/tree/main/claude-code/mods/token-weather).

**Honest gap assessment.** "Context monitor" and "handoff skill" are both well covered. Automatic `/clear` handoff now exists through mods. The remaining gap is narrow but real. No project I found combines all of these:
- (a) an *early* checkpoint tied to cost and focus, not overflow;
- (b) a **human-in-the-loop** decision (clear / compact / wait) instead of an automatic clear;
- (c) a git-tracked **in-repo** HANDOFF.md;
- (d) solid **Windows** support;
- (e) a published eval suite that shows it helps.

If we can't show (e) with numbers, contributing to an existing project may be the better use of time.

## Q5. Cross-platform and testing

**How hook commands run** (hooks.md, "How command hooks run" + "Windows PowerShell tool")
- Shell form: `sh -c` on macOS/Linux. On Windows, Git Bash, or **PowerShell when Git Bash isn't installed**. The `shell` field can be `"bash"` or `"powershell"`. For PowerShell, `pwsh.exe` is auto-detected, with fallback to `powershell.exe` 5.1.
- Exec form (`args` present): no shell. On Windows the command "must resolve to a real executable such as `.exe`". `.cmd`/`.bat` shims need shell form.
- Default timeout is 600 s for command hooks and **30 s for UserPromptSubmit**, which "blocks model processing until it completes".
- `PostToolBatch` runs **once per batch** of tool calls, "before Claude Code sends the next request". That's cheaper than our per-tool `PostToolUse`. `async: true` runs a hook in the background.
- In a PowerShell hook, `$CLAUDE_PROJECT_DIR` resolves to `$null`. Use `${CLAUDE_PROJECT_DIR}` or `$env:`.

**What Claude Code guarantees** (https://code.claude.com/docs/en/setup.md)
- The native installer is a standalone binary. Even the npm package "installs the same native binary… [it] does not itself invoke Node". **Node is not guaranteed. Python is never mentioned.**
- Git for Windows is optional. Without it, Claude Code uses PowerShell.

**Recommended runtime**
- Use an exec-form hook: `{"type":"command","command":"node","args":["${CLAUDE_PLUGIN_ROOT}/scripts/checkpoint.mjs"]}`.
  - It is the same executable name on all OSes. Python is `python3` on macOS/Linux but often `python` or `py` on Windows.
  - There is no shell quoting, and Git Bash vs PowerShell doesn't matter.
  - Use zero npm dependencies.
- Document "requires Node ≥18 on PATH". This is a trade-off: if `node` is missing the hook fails to start. That's visible in the debug log as `failed to start` (hooks.md), but there is no in-session warning (not documented).
- Long term, the only runtime with zero dependencies is a **mod** (JS inside Claude Code).

**Testing and evaluation**
- `claude plugin validate --strict` (manifest, paths, hooks quoting) and `claude plugin details` (manifest-reference.md, create-marketplace.md).
- `claude plugin eval` (v2.1.269+, https://code.claude.com/docs/en/plugin-evals.md):
  - Cases live in `evals/<case>/prompt.md` + `graders/*.md`. Free graders: `regex`, `tool_used`, `tool_order`, `file_exists`. Judge graders: `llm`, `baseline`. No custom-code graders.
  - Each case runs 3× with the plugin and 3× without it. `context.history_file` seeds an earlier `.jsonl` conversation, which is perfect for simulating a long session.
  - Every run is real model usage. Use `--ablation none`, `--max-cost-usd`, and free graders while iterating. `claude plugin eval init` drafts cases.
  - Whether plugin hooks fire inside eval runs, and whether a seeded history raises the measured context: **not documented** (see Open questions).
- Hook unit tests: pipe synthetic stdin JSON plus a synthetic transcript JSONL into the script and assert on stdout. The hook docs show hooks reading stdin but give no formal recipe (hooks.md). Debug with `claude --debug-file <path>` and look for `Hooks: …` lines with durations (v2.1.296+).
- Mods: `claude plugin test` runs `*.test.ts` without a session, 5 s per test (https://code.claude.com/docs/en/plugins/mods/reference.md).
- Skill authoring: "Create evaluations BEFORE writing extensive documentation" (three scenarios, baseline first). "There is not currently a built-in way to run these evaluations" in that API-side doc (best-practices). For Claude Code, `claude plugin eval` now fills that role.

---

## Upgrade list

### P0: must have before publishing

> **Status 2026-12-11: all 11 items implemented in v0.1.0** (see `CHANGELOG.md`). Choices made: Node exec-form hook (#7); skill dir renamed to `checkpoint`, so the command is `/context-checkpoint:checkpoint` (#8); default is an absolute 120k-token threshold, with `threshold_percent` as an option (#6). Verified: `node --test` 16/16, `claude plugin validate --strict` passes, `claude plugin details` = ~139 always-on tokens. Live smoke test (Windows, `claude -p --plugin-dir`, Haiku 5.5, threshold 10k, $0.005): UserPromptSubmit ran silent (no assistant usage yet), PostToolUse:Bash fired the checkpoint (30k tokens; window 1000k read correctly from the user's `modelSettings.claude-haiku-5-5.autoCompactWindow`), the model invoked `context-checkpoint:checkpoint`, `${CLAUDE_PLUGIN_DATA}` was substituted (state in `~/.claude/plugins/data/context-checkpoint-inline/`), each hook run took 70-180 ms. The HANDOFF write was denied only because `-p` had no write permission. Installing from the marketplace verified later the same day (v0.2.0, clean `CLAUDE_CONFIG_DIR`): `claude plugin marketplace add Yv4cs/context-checkpoint` + `claude plugin install context-checkpoint@context-checkpoint` succeed; a shell install does not prompt for `userConfig` (the hook's defaults apply), and the installed copy passes `validate --strict` and fires on a synthetic 130k transcript.

1. **Restructure as a plugin:** `.claude-plugin/plugin.json` (name, version, description, author, license, repository, homepage, keywords) + `.claude-plugin/marketplace.json` (`source: "./"`) + `hooks/hooks.json` + `skills/context-checkpoint/SKILL.md` + `scripts/` + README + LICENSE. Reason: the only way to ship an always-on trigger. Sources: manifest-reference.md, publish.md, hooks.md (skill hooks run only after invoke).
2. **Fix the subagent bug:** ignore hook events that carry `agent_id`. Otherwise the checkpoint can be injected into a subagent and disarm. Source: hooks.md ("agent_id… present when a hook fires inside a subagent"; PostToolUse `additionalContext` goes "next to the tool result").
3. **Move state to `${CLAUDE_PLUGIN_DATA}`**, not next to the script, and prune old session files. Reason: the plugin root changes on every update. Source: manifest-reference.md.
4. **Remove owner-specific content:**
   - the Vietnamese `systemMessage` → English, or let the skill answer in the user's language;
   - "the owner" → "the user";
   - ROADMAP/EXPERIMENTS/auto-memory steps → optional and generic;
   - make the HANDOFF path configurable.
   Reason: community use. Source: best-practices (consistent, generic, third-person descriptions).
5. **Replace env vars with `userConfig`** (`threshold_tokens` or `threshold_pct`, `handoff_path`). Read `CLAUDE_PLUGIN_OPTION_*`. Source: manifest-reference.md, "User configuration".
6. **Window detection instead of a hard-coded 400k.** Check, in order:
   - `CLAUDE_CODE_AUTO_COMPACT_WINDOW`;
   - `modelSettings.<model>.autoCompactWindow` / `autoCompactWindow` in settings;
   - `CLAUDE_CODE_DISABLE_1M_CONTEXT` → 200k;
   - otherwise 400k.
   Better still: default to an **absolute token threshold** (e.g. 120k), which doesn't depend on the model. Treat a 0 reading after compaction as unknown. Source: model-config.md, statusline.md.
7. **Portable runtime:** rewrite the hook as a dependency-free Node script in exec form, or keep Python and document it clearly. Fail silently if parsing fails. Source: setup.md (no bundled Node/Python), hooks.md (exec form, Windows shells).
8. **Update the hook text to the namespaced skill name** (`context-checkpoint:context-checkpoint`), or rename the skill dir (e.g. `checkpoint`). Keep the skill `name` equal to its directory name. Source: components.md, agentskills.io spec.
9. **SKILL.md hardening:**
   - third-person description with triggers;
   - workflow first (5k re-attach cap);
   - sections: decisions, failed approaches / unresolved bugs, references by path, timestamp + "verify live state";
   - no secrets;
   - advice table that adds the cache-TTL and "two failed corrections" rows.
   Sources: best-practices, skills.md, E, BP, C.
10. **`claude plugin validate --strict`** passes, plus hook unit tests with synthetic stdin and transcripts (threshold, re-arm, subagent skip, missing or corrupt transcript). Source: publish.md, hooks.md.
11. **README that is honest about scope:** what it measures (transcript-derived, undocumented format), Node requirement, Windows notes, how it differs from auto-handoff mods, and a warning to remove old `settings.local.json` hooks to avoid double runs. Source: hooks.md (plugin copies don't dedupe), BP (context no longer the main constraint).

### P1: soon after

> **Status 2026-12-11: items 1-6 done in v0.2.0.** PostToolBatch replaces PostToolUse; PreCompact hook; Current-task injection after compact only (after clear: pointer, to save tokens on new topics); evals in `evals/` (results in `evals/RESULTS.md`); version bumped; manual trigger = `/context-checkpoint:checkpoint` (skills are user-invocable by default). Live-verified on Windows: PostToolBatch fires the checkpoint, PreCompact output reaches compaction, SessionStart(compact) injects the section. Answer to an open question: plugin hooks do load in `claude plugin eval` runs (plugin-evals docs).

1. **`PostToolBatch` instead of `PostToolUse(*)`** (fewer process spawns). Keep a short timeout on `UserPromptSubmit`. Source: hooks.md.
2. **PreCompact hook:** print compaction instructions that preserve HANDOFF next steps, decisions, and failed approaches. This covers users who let auto-compact run. Source: hooks.md (PreCompact stdout), C ("Compact instructions").
3. **SessionStart(`compact|clear`):** inject the "Current task" section itself (truncated well under 10,000 chars), not only a pointer. Source: CW, hooks.md.
4. **Eval suite** (`evals/`):
   - (a) a seeded long `history_file` + checkpoint message → `tool_used: Skill`, `file_exists: HANDOFF.md`, `regex` for the required headings;
   - (b) a short task → the skill must *not* fire (`arm: both`, max 0);
   - (c) an `llm` grader on whether the advice matches the situation.
   Run with `--ablation none` and a cost cap. Source: plugin-evals.md, best-practices ("three evaluations").
5. **`engines`** set only if you need a recent feature (it breaks v2.1.75 and older). Bump `version` on each release and tag with `claude plugin tag`. Source: manifest-reference.md, publish.md.
6. Optional **`/context-checkpoint:checkpoint` manual trigger** (`user-invocable`), so users can checkpoint on demand. Source: skills.md.

### P2: later or optional
1. **Mod variant** using `$.session.usage()` (exact tokens, window, and percent), an AbovePrompt line instead of `systemMessage`, and an *opt-in* button for `$.session.compact({instructions})`. No external runtime. Source: mods/api.md, claude-code.d.ts, token-weather.
2. Optional status line snippet for users without a HUD, documented, not installed automatically. Source: statusline.md. **Done in v0.2.2** (`scripts/statusline.mjs`). Re-checked docs on 2026-12-11: still no plugin way to set `statusLine`; `${CLAUDE_PLUGIN_ROOT}` changes per version, so users copy the script to a stable path.
3. Submit to Anthropic's directory once evals show a positive Δ. Source: publish.md.
4. Use PostCompact `compact_summary` to compare against the HANDOFF (a quality metric for the README). Source: hooks.md.

## Open questions
- Do plugin **hooks fire inside `claude plugin eval` runs**, and does a seeded `history_file` count toward the transcript the hook reads? Not documented. Test with `--keep-temp`.
- Is `transcript_path` in a subagent's hook input the main transcript or the subagent's? Not documented.
- Can a plugin ship a `statusLine`? Not documented in the pages read.
- Default threshold: 30% of the auto-compact window, or an absolute value such as 120k? Choose with eval data, since Anthropic gives no number below the auto-compact window.
- Positioning: Anthropic now says context exhaustion is rare (BP). Does an early checkpoint measurably cut cost or raise quality? We need a before/after measurement before claiming "saves tokens".
- Mods maturity: the docs say mods are on by default from v2.1.287, while community authors call them experimental. Organizations may block user mods. Is a mod-only release acceptable?
- Name collision: should the skill directory be renamed so the command reads `/context-checkpoint:checkpoint`?
