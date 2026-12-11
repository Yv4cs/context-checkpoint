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

## Run 2: 5 runs per arm (2026-12-11)

`claude plugin eval . --model haiku --runs 5 --allow-tools Write Edit --max-cost-usd 0.25`, Claude Code 2.1.341, 30 agent runs + judge, 422 s, **$0.085** (reported cost; on a subscription it is drawn from plan usage).

| Case | With plugin: score / all graders pass | Without plugin | Δ score |
|---|---|---|---|
| `checkpoint-on-signal` | 0.94 / 3 of 5 | 0.69 / 1 of 5 | +0.26 |
| `manual-request` | 1.00 / 5 of 5 | 0.20 / 1 of 5 | +0.80 |
| `no-trigger` | 1.00 / 5 of 5 | 1.00 / 5 of 5 | 0 |
| **Overall** | **0.98** | | **mean +0.35** |

- With the plugin, every run wrote the handoff with the decision, the failed `tenacity` approach, next steps and the open question, and none copied the API key. The 2 failures are both the LLM-judged `advice` grader (votes FAIL-PASS-FAIL and FAIL-FAIL-FAIL). One run advised "finish the three small steps, then /clear", which the grader text calls reasonable; the other advised "/clear now" after a long note that it could not find the project in the sandbox. The judge looks strict on these; the grader was **not** changed after seeing the results. Tightening the skill's final-message format (one recommendation line first) is a possible next step, to be measured on a fresh run.
- Same caveats as run 1: one model, the hook's measurement is not exercised by these prompts.
