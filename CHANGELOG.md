# Changelog

## 0.2.0 (unreleased)
- `PostToolBatch` replaces `PostToolUse`: one hook process per batch of tool calls instead of one per tool.
- New `PreCompact` hook: instructions that make compaction summaries keep goal, decisions, failed approaches, next steps, open questions, and paths/IDs.
- After `/compact`, the handoff's `## Current task` section is injected (max 4,000 chars). After `/clear`, still a pointer only.
- Eval suite (`evals/`): checkpoint on signal, manual request, and a must-not-trigger case.
- `.gitattributes` forces LF line endings.
- 20 unit tests; live smoke tests on Windows for PostToolBatch, PreCompact, and SessionStart(compact).

## 0.1.0 (unreleased)
- First plugin release, built from a personal settings hook.
- Hook rewritten in dependency-free Node (exec form: no shell, same command on every OS).
- Skips hook events from subagents, so the one-time checkpoint always reaches the main thread.
- `userConfig`: `threshold_tokens` (default 120k), `threshold_percent`, `handoff_path`.
- Auto-compact window detection (env, settings, 200k models) instead of a hard-coded 400k.
- State in `${CLAUDE_PLUGIN_DATA}`, pruned after 7 days.
- After `/clear` or `/compact`, the pointer to the handoff file is injected only if the file exists.
- Skill renamed to `checkpoint` (`/context-checkpoint:checkpoint`); generic, English, answers in the user's language; handoff template with decisions, failed approaches, timestamp, and no-secrets rule.
- 16 unit tests (`node --test`); live smoke test on Windows.
