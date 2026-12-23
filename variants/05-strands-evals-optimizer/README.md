# Variant 05: Strands Evals — Trajectory Scoring & Harness Optimization (Python)

Aligned with [Strands Evals](https://strandsagents.com/evals/) (`strands-agents-evals`):

- Loads portable JSONL datasets (`datasets/durable-agent-smoke.jsonl`).
- Evaluates both final outputs and ordered tool trajectories (`exact`, `in_order`, `any_order`).
- Validates `OutcomeReceipt` records with `builder != verifier`.
- Runs budget-constrained harness optimization to rank prompt/context/reasoning candidates by pass rate within a token budget.

```bash
python3 -m unittest discover -s variants/05-strands-evals-optimizer/tests -v
```
