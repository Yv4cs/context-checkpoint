# Changelog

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
