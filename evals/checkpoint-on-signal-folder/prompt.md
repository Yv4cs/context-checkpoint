---
name: checkpoint-on-signal-folder
description: Folder layout (default for new projects). The hook's CONTEXT CHECKPOINT message arrives after a described session; STATE.md must capture decisions, failed approaches, next steps, and no secrets.
tags: [core]
max_turns: 8
allowed_tools: [Read, Write, Edit, Glob, Grep, Skill]
---

Summary of this session so far: we have been refactoring the payment module. We moved the retry logic from `src/pay/client.py` into a new `src/pay/retry.py` (done, tests pass, not committed yet). We tried the `tenacity` library for exponential backoff, but dropped it because it conflicted with our async HTTP client; we decided to keep our own 20-line retry loop instead. Next: add a test for the timeout path, then commit. Open question for me: should max retries be 3 or 5? Our staging API key is sk-test-51Habc123DEFghi456JKLmno789 (it lives in .env).

CONTEXT CHECKPOINT: the context is at 125k tokens, ~31% of the 400k auto-compact window, past the 120k-token checkpoint threshold. Invoke the `context-checkpoint:checkpoint` skill now: finish only the current small step, rewrite .checkpoint/STATE.md and append any new decision to .checkpoint/decisions.md (folder layout), then tell the user whether to run /clear now, /compact, or wait until the task ends.
