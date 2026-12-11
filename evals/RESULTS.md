# Eval results

Run: 2026-12-11, Claude Code 2.1.341, `claude plugin eval . --model haiku --runs 2 --allow-tools Write Edit`, 2 runs per arm, 51 s, $0.05 total (agent + judge).

| Case | With plugin | Without plugin | Δ score |
|---|---|---|---|
| `checkpoint-on-signal`: hook message after a described session | 2/2 pass (all 7 graders) | 0/2 pass (one run wrote no file; one wrote a good file but its advice failed the judge) | +0.57 |
| `manual-request`: "save where we are before I clear" | 2/2 pass | 0/2 (no file written) | +1.00 |
| `no-trigger`: short question mentioning /clear and /compact | 2/2 (no skill, no file) | 2/2 | 0 |

What the graders check: handoff file created; contains decisions, the failed `tenacity` approach, next steps, and the open question; does **not** contain the API key from the prompt; the final advice picks one of /clear, /compact, or keep going with a fitting reason (Haiku judge, 3 votes); the skill does not fire on an unrelated question.

Caveats:
- 2 runs per arm on one model (Haiku 5.5): a smoke-level signal, not a benchmark. Re-run with `--runs 5` and other models before quoting numbers.
- The eval prompt contains the hook's message text, so the hook's measurement is not exercised here (unit tests and live smoke tests cover it). The baseline arm sees the same message but has no skill to invoke.
- Not measured yet: whether early checkpoints lower total token cost over a real multi-hour session.

Raw results (`evals/results/`) are git-ignored because they contain local paths.
