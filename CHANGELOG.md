# Changelog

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
