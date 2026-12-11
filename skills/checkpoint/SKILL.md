---
name: checkpoint
description: Saves the session state to an in-repo checkpoint (.checkpoint/STATE.md by default, or HANDOFF.md) and advises the user whether to /clear, /compact, or keep going. Use when a "CONTEXT CHECKPOINT" message arrives from the context-checkpoint hook, or when the user asks for a handoff, checkpoint, session summary before clearing, or "save where we are".
---

# Context checkpoint

Claude cannot run `/clear` or `/compact` itself. This skill saves what a fresh session needs, then the user decides with one command. Language: answer in English by default. If the user mostly writes in another language in this session (not just one short message), answer in that language. Write checkpoint files in the language they already use; new ones in English.

## Checklist (do these in order)

1. **Reach a safe stopping point.** Finish only the current small step. Never leave a half-edited file. Don't start a new big step. If a background job is still running, note its ID and what it produces.
2. **Write the checkpoint** (layout below). Use the path given in the checkpoint message. Without one: the `.checkpoint/` folder at the project root, unless the project has a `HANDOFF.md` and no `.checkpoint/`, then that file.
3. **Advise the user** in the final message, using the format and table below: one recommendation, one-line reason.
4. **Stop.** Continue the task only if the user says so.

## Folder layout (`.checkpoint/`)

A fresh session reads only `STATE.md`. Every other file is read on demand, so keep what the next step needs in `STATE.md` and nothing else.

| File | What to do | Size |
|---|---|---|
| `STATE.md` | **Rewrite it whole** (Write) with the template below. | under ~60 lines |
| `decisions.md` | **Append** one line per new decision: `- YYYY-MM-DD: decision, because reason (rejected: X)`. Never rewrite it. Create it only when there is a decision. | past ~40 lines, move the oldest to `archive/` |
| `notes.md` | Long-lived facts that rarely change (project status, conventions, watch-outs). Edit only the lines that changed. | keep short |
| `auto-snapshot.md` | Written by the hook at /clear. Don't edit. If it is newer than `STATE.md`, fold what still matters into `STATE.md`. | |
| `archive/` | Finished work and old decisions. Never read by default. | |

**Don't touch a file that has nothing new.** A checkpoint that rewrites only `STATE.md` is the normal, cheapest case. Don't create empty placeholder files.

If the folder is new and the project root has a `HANDOFF.md`: build `STATE.md` from its current task, move long-lived sections to `notes.md` and its decisions to `decisions.md`, then replace `HANDOFF.md` with one line: `Moved to .checkpoint/STATE.md`.

### STATE.md template

```markdown
# State (updated YYYY-MM-DD HH:MM)

> Re-check live state (git status, branch, running jobs, servers) before acting on this file.

## Current task
- **Goal:** one line.
- **Done this session:** files changed (committed or not), results measured. Mark what was verified vs not verified.
- **Decisions this task depends on:** one line each, so they are not re-asked (reasons live in decisions.md).
- **Failed approaches / unresolved bugs:** what was tried and did not work, with the symptom.
- **Next steps:** exact and ordered, so a fresh session can start without asking.
- **Open questions:** waiting on the user.
- **Resume:** commands to get back to a working state; anything running or left temporary.

## Blockers
Only what affects the next steps.

## References
Paths, commits, URLs, issue IDs. Point to them; don't paste their contents.
```

## Single-file layout (`HANDOFF.md` or a file path)

Same template in one file (title `# Handoff`), under ~80 lines. **Rewrite, don't append.** Keep other existing sections (status tables, watch-outs) and update only what changed; replace the old "Current task" section. Fold the `Auto snapshot` section (written by the hook at /clear) into it, then delete that section. Move history out (to a changelog or archive) instead of letting the file grow.

## Both layouts

**Never** write secrets, API keys, tokens, passwords, or personal data into checkpoint files. They may be committed.

If the project keeps other progress files (roadmap checkboxes, changelog, experiment logs), update them too if they are behind. Skip this if the project has none.

## Advice table

| Situation | Recommend |
|---|---|
| Task done, or at a clean boundary, and the checkpoint has everything | **`/clear` now.** Free; the next session starts from the checkpoint. |
| Mid-task with live context that is hard to write down (debugging state, a long diff under review) | **`/compact <focus>`** now, e.g. `/compact keep the failing test and the stack trace`. |
| One or two short steps from done | **Keep going**, then `/clear` at the end. |
| The user is stepping away longer than the prompt-cache lifetime (~5 min on API keys, ~1 h on subscriptions) | **`/clear`.** An expired cache makes the next message and any `/compact` expensive. |
| Two corrections in a row have failed | **`/clear`** and restart with a better prompt built from the checkpoint. |

## Final message format

The user reads the first line and acts on it. Keep the whole message under ~6 lines, in this order:

1. **Recommendation line first:** exactly one of `/clear` now, `/compact <focus>`, or keep going, plus a reason that fits on the same line. Never offer a choice ("either ... or ..."); "keep going, then `/clear` when done" counts as one recommendation.
2. Where the checkpoint was saved (one line).
3. What to type after clearing, if you recommended `/clear` or `/compact`.
4. Caveats last, one line each, only if they change the decision (e.g. "Tests were not run, so the checkpoint marks them unverified").

Never say or imply that you ran `/clear` or `/compact`: only the user can.

Example:

> Suggest: **`/clear` now**, because the refactor is done and the tests pass.
> Checkpoint saved to `.checkpoint/STATE.md`.
> After clearing, type: `continue`.
