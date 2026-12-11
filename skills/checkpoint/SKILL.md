---
name: checkpoint
description: Saves the session state to an in-repo handoff file (HANDOFF.md by default) and advises the user whether to /clear, /compact, or keep going. Use when a "CONTEXT CHECKPOINT" message arrives from the context-checkpoint hook, or when the user asks for a handoff, checkpoint, session summary before clearing, or "save where we are".
---

# Context checkpoint

Claude cannot run `/clear` or `/compact` itself. This skill saves what a fresh session needs, then the user decides with one command. Language: answer in English by default. If the user mostly writes in another language in this session (not just one short message), answer in that language. Write the handoff file in the language it already uses; a new one in English.

## Checklist (do these in order)

1. **Reach a safe stopping point.** Finish only the current small step. Never leave a half-edited file. Don't start a new big step. If a background job is still running, note its ID and what it produces.
2. **Write the handoff file.** Use the path given in the checkpoint message; otherwise `HANDOFF.md` at the project root. **Rewrite, don't append.** Keep it under ~80 lines: the smallest set of facts a fresh session needs. Use the template below.
3. **Advise the user** in the final message, using the format and table below: one recommendation, one-line reason.
4. **Stop.** Continue the task only if the user says so.

## Handoff template

```markdown
# Handoff (updated YYYY-MM-DD HH:MM)

> Re-check live state (git status, branch, running jobs, servers) before acting on this file.

## Current task
- **Goal:** one line.
- **Done this session:** files changed (committed or not), results measured. Mark what was verified vs not verified.
- **Decisions taken:** choices already made and why, so they are not re-asked.
- **Failed approaches / unresolved bugs:** what was tried and did not work, with the symptom.
- **Next steps:** exact and ordered, so a fresh session can start without asking.
- **Open questions:** waiting on the user.
- **Resume:** commands to get back to a working state; anything running or left temporary.

## References
Paths, commits, URLs, issue IDs. Point to them; don't paste their contents.
```

If the file already exists with other sections (status tables, watch-outs, long-lived notes), keep them and update only what changed; replace the old "Current task" section. Move history out (to a changelog or archive) instead of letting the file grow.

**Never** write secrets, API keys, tokens, passwords, or personal data into the handoff file. It may be committed.

If the project keeps other progress files (roadmap checkboxes, changelog, experiment logs), update them too if they are behind. Skip this if the project has none.

## Advice table

| Situation | Recommend |
|---|---|
| Task done, or at a clean boundary, and the handoff has everything | **`/clear` now.** Free; the next session starts from the handoff file. |
| Mid-task with live context that is hard to write down (debugging state, a long diff under review) | **`/compact <focus>`** now, e.g. `/compact keep the failing test and the stack trace`. |
| One or two short steps from done | **Keep going**, then `/clear` at the end. |
| The user is stepping away longer than the prompt-cache lifetime (~5 min on API keys, ~1 h on subscriptions) | **`/clear`.** An expired cache makes the next message and any `/compact` expensive. |
| Two corrections in a row have failed | **`/clear`** and restart with a better prompt built from the handoff. |

## Final message format

The user reads the first line and acts on it. Keep the whole message under ~6 lines, in this order:

1. **Recommendation line first:** exactly one of `/clear` now, `/compact <focus>`, or keep going, plus a reason that fits on the same line. Never offer a choice ("either ... or ..."); "keep going, then `/clear` when done" counts as one recommendation.
2. Where the handoff was saved (one line).
3. What to type after clearing, if you recommended `/clear` or `/compact`.
4. Caveats last, one line each, only if they change the decision (e.g. "Tests were not run, so the handoff marks them unverified").

Never say or imply that you ran `/clear` or `/compact`: only the user can.

Example:

> Suggest: **`/clear` now**, because the refactor is done and the tests pass.
> Handoff saved to `HANDOFF.md`.
> After clearing, type: `read HANDOFF.md and continue`.
