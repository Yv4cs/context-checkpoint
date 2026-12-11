# Changelog

## 0.3.1 (unreleased)
- **Folder layout `.checkpoint/`, default for new projects.** `STATE.md` is the only file read at resume (rewritten whole, under ~60 lines); `decisions.md` (append one line per decision) and `notes.md` (long-lived facts) are read on demand; `archive/` never. Projects that already have a `HANDOFF.md` and no `.checkpoint/` keep the single file. `handoff_path` default is now empty (auto); a path ending in `/` selects a folder. Reasons and sources: `docs/handoff-format-research.md`.
- **0-token auto snapshot at `/clear` and exit** (`SessionEnd` hook): last requests, files edited, last commands, git state, and Claude's last message, from the transcript, with likely secrets redacted. Folder layout: `.checkpoint/auto-snapshot.md` (overwritten); single file: a marked `Auto snapshot` section (replaced, never appended). Only where a checkpoint already exists. New option `snapshot_on_clear` (`on` | `off`).
- After `/clear`, the pointer names `auto-snapshot.md` only when it is newer than `STATE.md`, and the other files by name only. After `/compact`, the whole `STATE.md` is injected (capped at 4,000 characters).
- Status line: a second line with the checkpoint state (tokens and % left before the auto-update, "Claude is updating…", "updated HH:MM · /clear is safe"). It follows the plugin's own threshold and path: the hook now stores them (`threshold`, `window`, `handoff`, `firedAt`) in its state file and `config.json`. New flags `--handoff`, `--data`, `--no-handoff`.
- Skill: folder layout, migration from `HANDOFF.md`, "don't touch a file with nothing new".
- Evals: new `checkpoint-on-signal-folder`; `manual-request` now expects `.checkpoint/STATE.md`; `no-trigger` also checks that no folder is created. Not re-run yet.
- **Threshold picker:** one `threshold` option with a list (`60k` … `300k`, `20%` … `60%`, default `120k`) in `/plugin configure`, instead of typing numbers into `threshold_tokens` / `threshold_percent`. The old options are removed from the menu but still read when `threshold` is not set. `audit_mode`, `snapshot_on_clear`, and `color` are pickers too.
- 27 new unit tests (75 in total).

## 0.3.0 (2026-12-11)
- New audit of unused context: `scripts/audit.mjs` reads this project's local transcripts (Skill/MCP/Agent tool calls, typed `/commands`, and the newest skill/agent/MCP listings for sizes) and finds skills, plugins, MCP servers, and custom subagents that are in every request but were not used here for 30 days.
- **Auto mode (default):** at startup, at most every `audit_every_days` (7) per project, it turns those items off in the project's `.claude/settings.local.json`: skills -> `skillOverrides: user-invocable-only` (same saving as `off`, `/name` keeps working), plugins without hooks -> `enabledPlugins: false`, `claude-artifacts` -> `enableArtifact: false`, all-unused claude.ai connectors -> `disableClaudeAiConnectors: true`, `.mcp.json` servers -> `disabledMcpjsonServers`. Then one `systemMessage` line (no tokens in Claude's context) says what was turned off, the saving, and how to undo, plus a `/mcp` hint for servers it cannot change.
- Safety: acts only with 5+ sessions over 7+ days of history; 7-day grace for new items; never touches itself; keeps the file's other keys and writes nothing if it does not parse; stores each previous value; an item you turn back on by hand is kept on for good.
- New skill `/context-checkpoint:audit [days] | apply [name ...] | undo [name ...]` (`disable-model-invocation`, so not in the per-request listing).
- Both skills answer in English by default and switch only when the user mostly writes in another language (not after one short message). The checkpoint skill keeps an existing handoff file's language and writes new ones in English. Hook and script output stays English.
- New settings `audit_mode` (`auto` | `remind` | `off`), `audit_window_days` (30, min 7), and `audit_every_days` (7).
- Clearer messages: shared `scripts/style.mjs` (icons, ANSI colors, aligned tables). The audit report, apply/undo results, startup message, and checkpoint notice now have a colored icon per section (✔ done, ⚠ can act, ✖ only you can act, ● kept), bold token savings, and cyan commands; the checkpoint notice adds a context-usage bar. New setting `color` (`on` | `off`); `NO_COLOR` is honored. `audit.mjs --text` colors only on a terminal, so Claude never reads escape codes.
- Fix: an item the audit already turned off was also listed under "can be turned off" while the newest skill listing predated the change.
- 17 new unit tests. The checkpoint skill is unchanged.

## 0.2.2 (2026-12-11)
- New optional status line, `scripts/statusline.mjs`: `ctx 87k / 120k · 22% of auto-compact`. Green, yellow from 60% of the threshold, red with `checkpoint due` past it. Reads the documented status-line JSON (`total_input_tokens`, `used_percentage`), with `--threshold`, `--percent`, and `--no-color` options. Not installed by the plugin (plugins cannot set `statusLine`, and the install path changes per version): the README shows how to copy it to a stable path.
- 11 new unit tests (31 in total). The hook and the skill are unchanged.

## 0.2.1 (2026-12-11)
- Verified the documented install path end to end: `marketplace add Yv4cs/context-checkpoint` + `install` in a clean config directory; the installed copy passes `validate --strict`, fires once at 130k tokens with no options set, and its PreCompact output is correct.
- README: a shell install does not prompt for the options; the defaults apply.
- Skill: new "Final message format" section. The recommendation (`/clear`, `/compact <focus>`, or keep going) comes first, on one line with its reason. Then the handoff path, what to type next, and caveats last. No "either ... or" choices. The goal is to fix the 2 misses on the LLM-judged `advice` grader in eval run 2. Not re-measured yet.

## 0.2.0 (2026-12-11)
- `PostToolBatch` replaces `PostToolUse`: one hook process per batch of tool calls instead of one per tool.
- New `PreCompact` hook: instructions that make compaction summaries keep goal, decisions, failed approaches, next steps, open questions, and paths/IDs.
- After `/compact`, the handoff's `## Current task` section is injected (max 4,000 chars). After `/clear`, still a pointer only.
- Eval suite (`evals/`): checkpoint on signal, manual request, and a must-not-trigger case.
- `.gitattributes` forces LF line endings.
- 20 unit tests; live smoke tests on Windows for PostToolBatch, PreCompact, and SessionStart(compact).

## 0.1.0 (2026-12-11)
- First plugin release, built from a personal settings hook.
- Hook rewritten in dependency-free Node (exec form: no shell, same command on every OS).
- Skips hook events from subagents, so the one-time checkpoint always reaches the main thread.
- `userConfig`: `threshold_tokens` (default 120k), `threshold_percent`, `handoff_path`.
- Auto-compact window detection (env, settings, 200k models) instead of a hard-coded 400k.
- State in `${CLAUDE_PLUGIN_DATA}`, pruned after 7 days.
- After `/clear` or `/compact`, the pointer to the handoff file is injected only if the file exists.
- Skill renamed to `checkpoint` (`/context-checkpoint:checkpoint`); generic, English, answers in the user's language; handoff template with decisions, failed approaches, timestamp, and no-secrets rule.
- 16 unit tests (`node --test`); live smoke test on Windows.
