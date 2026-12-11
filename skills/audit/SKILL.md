---
name: audit
description: Finds skills, plugins, MCP servers, and subagents that sit in every request's context but were not used in this project recently, turns them off for this project, or undoes that.
argument-hint: "[days] | apply [name ...] | undo [name ...]"
disable-model-invocation: true
---

# Context audit

Every listed skill, plugin skill, MCP server, and subagent adds its description to **every request**, used or not. The script below measures that from the local session transcripts and turns unused items off **for this project only**, in `.claude/settings.local.json`, remembering the old values so they can be restored. Language: answer in English by default. If the user mostly writes in another language in this session (not just one short message), answer in that language. Keep item names, settings keys, and commands as they are.

Arguments: `$ARGUMENTS`. Pick the mode from the first word:

| First word | Mode |
|---|---|
| empty or a number | **report** (the number = days, default 30) |
| `apply` | **apply** the rest of the words as names, or everything if none |
| `undo` | **undo** the named items, or everything the audit turned off if none |

The script (local, no network): `node "${CLAUDE_PLUGIN_ROOT}/scripts/audit.mjs" --data "${CLAUDE_PLUGIN_DATA}" --text` plus the flags below. Add `--project <dir>` only if the project root is not the current directory.

## Report (`--days N`)

1. Run it with `--days N`.
2. Answer short:
   - First line: the possible saving (`~N tokens per request`) and how many items.
   - If the output has a `Note:` about little history, say so: zero uses over a few days is weak evidence.
   - A table of the items under "Changes it can make" and "Only you can turn these off" (name, kind, ~tokens). Mention kept/new items as one count, not a list. Mention "Already turned off by the audit" items as one line.
   - What the changes do, once: skills become `user-invocable-only` (Claude no longer sees them in every request; `/name` still works); unused plugins without hooks are disabled for this project; `claude-artifacts`, all-unused claude.ai connectors, and unused `.mcp.json` servers are turned off by setting. Plugins marked `review` have hooks that may work in the background: only mention them. Other MCP servers: the user turns them off with `/mcp`. Subagents marked `unused`: report only.
3. Ask one question: apply all, some (by name), or none.
4. If approved, run it with `--apply` (all) or `--apply name1 name2` (names as shown in the report), then close as below.

## Apply / Undo

Run it with `--apply [names]` or `--undo [names]` and report the script's one-line result.

## Closing (≤4 lines)

What changed, that it applies to this project only, that it takes effect in the next session (`/clear` or restart), and how to reverse it (`/context-checkpoint:audit undo [name]`). After an undo, say those items will be left on from now on. List any `/mcp` steps.

## Rules

- Change settings only through the script. Never edit `~/.claude/settings.json` or `~/.claude.json` unless the user asks for all projects.
- Never turn off `context-checkpoint` or its skills (the script already skips them).
- If the script prints an error or no listing, say what failed and stop; don't guess from memory.
