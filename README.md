# context-checkpoint

A small Claude Code plugin. When a session's context grows past a threshold (120k tokens by default), Claude stops at a safe point, writes an in-repo `HANDOFF.md`, and tells you whether to `/clear`, `/compact`, or keep going. You decide; nothing is cleared automatically.

It also turns off skills, plugins, and MCP servers that sit in every request but you never use in this project, and tells you what they cost ([Audit](#audit-unused-skills-plugins-and-mcp-servers)).

```
 you work ──► context passes 120k ──► hook fires once
                                        │
                                        ▼
                     Claude finishes the current small step
                     rewrites HANDOFF.md (goal, done, decisions,
                     failed approaches, next steps, open questions)
                                        │
                                        ▼
               "Suggest: /clear now, because ...  After clearing,
                type: read HANDOFF.md and continue"
                                        │
               you type /clear ──► new session: the hook reminds
                                   Claude that HANDOFF.md exists
```

## Why

Context is not something you usually run out of any more: current models have large windows and auto-compact near 400k tokens. The reasons to checkpoint earlier are **cost and focus**:

- Every message re-sends the whole context. A focused 30k-token session is cheaper per turn than a 300k one.
- Answers get worse as the context fills with stale tool output ("context rot").
- `/clear` is free. A long `/compact` is itself a large request, more so after the prompt cache has expired.

The plugin makes the cheap option easy: the state lives in a file in your repo, so a fresh session can pick up the work.

## Install

Requires **Node.js 18+ on your PATH** (Claude Code does not bundle Node). Works on macOS, Linux, and Windows (the hook runs `node` directly, with no shell, so Git Bash vs PowerShell does not matter).

```bash
claude plugin marketplace add Yv4cs/context-checkpoint
claude plugin install context-checkpoint@context-checkpoint
```

Third-party marketplaces do not auto-update by default. Run `claude plugin update context-checkpoint` to get new versions.

**If you used an earlier copy of this hook in your `settings.json` / `settings.local.json`, remove those hook entries.** Plugin hooks are not de-duplicated against settings hooks, so you would get two checkpoints.

## Use

Nothing to do: the hook checks the context on every prompt and after each batch of tool calls. You can also run the skill yourself at any time:

```
/context-checkpoint:checkpoint
```

## What else it does

- **Steers compaction.** Before any `/compact` or auto-compact, a `PreCompact` hook asks the summary to keep the goal, decisions, failed approaches, next steps, open questions, and paths/commands/IDs, and to drop redundant tool output.
- **Restores the task after compaction.** Right after a compaction, it injects the `## Current task` section of the handoff file (capped at 4,000 characters), so Claude does not need an extra file read.
- **After `/clear` it only points to the file** (~60 tokens). The next task may be unrelated, so it does not pay ~1k tokens for a section you may not need.

All of this happens only in projects that have the handoff file, except the compaction instructions, which help any session.

## Audit: unused skills, plugins, and MCP servers

Every listed skill, plugin skill, MCP server, and subagent puts its description into **every request**, whether you use it or not. Most people never check which ones they use.

**Automatic (default).** At startup, at most once every 7 days per project, a local script (`scripts/audit.mjs`) reads this project's session transcripts: what Claude actually called (Skill, MCP tools, subagents) and what you typed (`/name`). Items unused here for 30 days (`audit_window_days`) are turned off **for this project only**, and you see one line (a `systemMessage`: shown to you, not added to Claude's context):

```
Context audit: turned off 12 item(s) unused in this project for 30 days, ~3.4k tokens per request saved:
claude-artifacts ~1.2k, anthropic-skills:docs ~258, ... +7 more. Skills still work as /name.
Takes effect in new sessions. Undo: /context-checkpoint:audit undo
```

| Item, if unused | What it writes in `.claude/settings.local.json` |
|---|---|
| Skill | `skillOverrides: { "name": "user-invocable-only" }`: Claude stops seeing it in every request; `/name` still works |
| Plugin without hooks | `enabledPlugins: { "id": false }` |
| `claude-artifacts` MCP | `enableArtifact: false` |
| claude.ai connectors, **all** unused | `disableClaudeAiConnectors: true` (only some unused: you get a `/mcp` hint) |
| Server from the project's `.mcp.json` | added to `disabledMcpjsonServers` |
| Other MCP servers | nothing: the line tells you to use `/mcp` (they live in `~/.claude.json`, which Claude Code itself writes) |
| Plugin with hooks, custom subagent | nothing: shown in the report only |

Safety rails: it acts only with 5+ sessions over 7+ days of history; anything first seen in the last 7 days is kept; `context-checkpoint` itself is never touched; nothing is written if `settings.local.json` is not valid JSON; other keys in the file are kept. Each change stores the previous value. If you turn something back on by hand, the audit notices and never turns it off again.

**By hand:**

```
/context-checkpoint:audit                 # report for the last 30 days (or /context-checkpoint:audit 60)
/context-checkpoint:audit apply [name]    # turn off all (or the named) unused items now
/context-checkpoint:audit undo [name]     # restore all (or the named) items, and keep them on for good
```

Set `audit_mode` to `remind` to get only a one-line reminder (when 500+ tokens per request could be saved) and decide yourself, or `off`. The audit skill itself is `disable-model-invocation`, so it adds nothing to the per-request listing. From a shell: `node scripts/audit.mjs --project . --text` (add `--apply` / `--undo`).

## Settings

Installing from the `/plugin` menu asks for these. `claude plugin install` from a shell does not ask; the defaults below apply until you change them in `/config`, with `/plugin configure context-checkpoint@context-checkpoint`, or at install time with `--config threshold_tokens=150000`.

| Option | Default | Meaning |
|---|---|---|
| `threshold_tokens` | `120000` | Fire once the context reaches this many tokens. |
| `threshold_percent` | `0` | If above 0, fire at this percent of the auto-compact window instead (see below). |
| `handoff_path` | `HANDOFF.md` | Handoff file, relative to the project root. |
| `audit_mode` | `auto` | Startup audit: `auto` turns unused items off (see [Audit](#audit-unused-skills-plugins-and-mcp-servers)), `remind` only shows a line, `off`. |
| `audit_window_days` | `30` | An item counts as unused if not used in this many days (7–365). Shorter turns off more, including monthly tasks; Claude Code keeps transcripts for `cleanupPeriodDays` (30 by default), so a longer window needs that raised too. |
| `audit_every_days` | `7` | How often the startup audit may run per project. `0` = never. |
| `color` | `on` | Colors and icons in the plugin's messages. `off` (or the `NO_COLOR` env var) = plain text. |

The checkpoint fires **once**. It re-arms only after the context drops below 60% of the threshold (after `/clear` or `/compact`), so it can fire again in the next long stretch.

**Auto-compact window** (used for the percentage in the notice and by `threshold_percent`): `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, then `autoCompactWindow` / `modelSettings.<model>.autoCompactWindow` in your settings files, then 200k for older 200k-window models or `CLAUDE_CODE_DISABLE_1M_CONTEXT`, otherwise 400k. It is a best guess; the absolute `threshold_tokens` default does not depend on it.

## Optional: status line

If you have no status line yet, `scripts/statusline.mjs` shows the context size against the checkpoint threshold on every turn:

```
ctx 87k / 120k · 22% of auto-compact
```

Green below 60% of the threshold, yellow up to it, red with `checkpoint due` past it. It reads the official status-line JSON (`context_window.total_input_tokens` and `used_percentage`), not the transcript. It shows `ctx –` before the first response and right after `/compact`, when Claude Code reports no size.

The plugin does not install it: plugins cannot set `statusLine`, and the plugin's install folder changes on every update. Copy the file to a stable path instead:

```bash
curl -fsSL -o ~/.claude/context-statusline.mjs \
  https://raw.githubusercontent.com/Yv4cs/context-checkpoint/context-checkpoint--v0.2.2/scripts/statusline.mjs
```

Then add to `~/.claude/settings.json`:

```json
{
  "statusLine": { "type": "command", "command": "node ~/.claude/context-statusline.mjs" }
}
```

- **Windows:** the command runs in Git Bash if it is installed, otherwise in PowerShell, which does not expand `~`. Use the full path with forward slashes, quoted if it has a space: `"command": "node \"C:/Users/Your Name/.claude/context-statusline.mjs\""`.
- **Match your plugin settings:** add `--threshold 150000` if you changed `threshold_tokens`, or `--percent 30` if you use `threshold_percent`. The script cannot read plugin options. `--no-color` (or the `NO_COLOR` env var) prints plain text.
- **Already have a status line?** Keep it. The plugin works without this script. Or pipe the same stdin to the script from your own: `echo "$input" | node ~/.claude/context-statusline.mjs`.

## What the handoff contains

The skill rewrites (does not append to) the handoff file, under ~80 lines:

- timestamp and a reminder to re-check live state (branch, running jobs) before acting;
- goal, what was done (verified vs not), **decisions taken**, **failed approaches / unresolved bugs**;
- exact next steps, open questions, commands to resume;
- references by path, commit, or URL instead of pasted content.

It never writes secrets into the file. Commit it or add it to `.gitignore`; your choice.

## Evidence

A small eval suite (`evals/`) compares runs with and without the plugin on Haiku 5.5. Latest run, 5 runs per arm: overall score **0.98 with the plugin**, mean Δ **+0.35** over no plugin; 13 of 15 runs passed every grader with the plugin vs 7 of 15 without (the must-not-trigger case passes either way). The 2 misses were the LLM-judged advice line. One model only: details and caveats in [`evals/RESULTS.md`](evals/RESULTS.md).

## Limits (read before installing)

- **How it measures the context:** hooks get no context-size field from Claude Code. The hook reads the token usage of the last main-thread assistant message from the session transcript file. That file format is **not documented** and may change. If parsing fails, the hook stays silent; it never blocks your session.
- The reading lags by one response: it is the size sent with the previous model call.
- Subagent activity is ignored (both subagent hook events and subagent transcript entries).
- Claude cannot run `/clear` or `/compact` itself. You type the command.
- The audit reads the same undocumented transcripts, including the skill/agent/MCP listing entries. It only knows this machine's history (Claude Code deletes transcripts after `cleanupPeriodDays`, 30 by default). Token counts are estimates (characters ÷ 4). A skill you use from another machine or only by hand in rare cases may look unused: that is why skills become `user-invocable-only`, which keeps `/name` working. Changes take effect in the next session. If Claude Code creates `.claude/settings.local.json` it is git-ignored; if the audit creates it first, check your `.gitignore`.
- State (one tiny JSON file per session) lives in the plugin's data directory (`~/.claude/plugins/data/...`) and is pruned after 7 days.

## How it compares

| | This plugin | Status-line HUDs (claude-hud, ccstatusline) | Manual handoff skills | Auto-handoff mods |
|---|---|---|---|---|
| Shows context size | in a one-time notice (always, with the optional status line) | always | no | yes |
| Prompts you to act | yes, early | no | no | acts for you |
| Handoff written to | your repo | none | temp dir / varies | Claude's state dir |
| Who clears | you | you | you | the mod |

If you want fully automatic clearing, use a mod-based tool instead. If you want a status-line gauge, this plugin works alongside one.

## Development

```bash
node --test                          # hook unit tests, no dependencies
claude plugin eval . --model haiku --allow-tools Write Edit --max-cost-usd 1 --no-publish   # behaviour evals (paid)
claude plugin validate --strict .    # manifest, hooks, skill checks
claude --plugin-dir .                # try it in a session without installing
```

Layout: `.claude-plugin/` (manifest + marketplace), `hooks/hooks.json`, `scripts/checkpoint.mjs` (the hook), `scripts/audit.mjs` (unused-items audit, apply/undo, startup hook), `scripts/statusline.mjs` (optional status line), `skills/checkpoint/SKILL.md`, `skills/audit/SKILL.md`, `tests/`, `evals/`. Design notes and sources: [`docs/packaging-research.md`](docs/packaging-research.md).

## License

MIT
