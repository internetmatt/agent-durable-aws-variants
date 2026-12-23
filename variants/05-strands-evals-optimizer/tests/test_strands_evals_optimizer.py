import os
import sys
import unittest
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

from strands_evals_optimizer import (  # noqa: E402
    AgentRunTrace,
    EvalCase,
    HarnessCandidate,
    OtelSpan,
    OutcomeReceipt,
    evaluate_case,
    extract_trajectory_from_otel_spans,
    load_jsonl_dataset,
    optimize_harness,
)


class TestStrandsEvalsOptimizer(unittest.TestCase):
    def test_loads_jsonl_and_scores_trajectory_and_output(self) -> None:
        dataset_path = Path(__file__).parent.parent / "datasets" / "durable-agent-smoke.jsonl"
        cases = load_jsonl_dataset(dataset_path)
        self.assertEqual(len(cases), 2)

        score = evaluate_case(
            cases[0],
            AgentRunTrace(
                output="Found durable handler in handler.ts",
                tools_called=["repo.search", "repo.stat", "repo.read"],
                tokens_used=600,
                cost_usd=0.002,
            ),
        )
        self.assertTrue(score.passed)
        self.assertEqual(score.trajectory_score, 1.0)

    def test_extracts_ordered_tool_trajectory_from_otel_spans(self) -> None:
        spans = [
            OtelSpan("tr-1", "s2", "tool.exec", "ok", 200, 240, {"gen_ai.tool.name": "repo.read", "tool.index": 1}),
            OtelSpan("tr-1", "s0", "model.turn", "ok", 100, 150, {"gen_ai.system": "bedrock"}),
            OtelSpan("tr-1", "s1", "tool.exec", "ok", 160, 190, {"gen_ai.tool.name": "repo.search", "tool.index": 0}),
        ]
        self.assertEqual(extract_trajectory_from_otel_spans(spans), ["repo.search", "repo.read"])

    def test_enforces_independent_verifier_on_outcome_receipt(self) -> None:
        with self.assertRaises(ValueError):
            OutcomeReceipt(
                task_id="t1",
                harness="strands-ts",
                model="claude-sonnet",
                builder="agent-a",
                verifier="agent-a",
                passed_first_try=True,
                accepted=True,
                tokens=400,
                cost_usd=0.001,
            )

    def test_optimizer_uses_train_val_test_splits_and_emits_reviewable_diff(self) -> None:
        cases = [
            EvalCase("c1", "Find durable", ["durable"], ["repo.search", "repo.read"], "in_order", max_tokens=1000),
            EvalCase("c2", "Gate deploy", ["approval"], ["release.plan", "approval.request"], "exact", max_tokens=1000),
            EvalCase("c3", "Check trace", ["durable"], ["repo.search", "repo.read"], "in_order", max_tokens=1000),
            EvalCase("c4", "Holdout test", ["approval"], ["release.plan", "approval.request"], "exact", max_tokens=1000),
        ]
        candidates = [
            HarnessCandidate("verbose-baseline", "Be super thorough", 60, "high"),
            HarnessCandidate("concise-tuned", "Use minimal tool steps", 20, "medium"),
        ]

        seen_test_for_baseline = False

        def fake_runner(candidate: HarnessCandidate, case: EvalCase) -> AgentRunTrace:
            nonlocal seen_test_for_baseline
            if candidate.name == "verbose-baseline":
                if case.case_id == "c4":
                    seen_test_for_baseline = True
                return AgentRunTrace(
                    output="durable approval",
                    tools_called=list(case.expected_tools),
                    tokens_used=1500,  # exceeds budget
                    cost_usd=0.01,
                )
            return AgentRunTrace(
                output="durable approval",
                tools_called=list(case.expected_tools),
                tokens_used=450,
                cost_usd=0.002,
            )

        res = optimize_harness(candidates, cases, fake_runner, max_avg_tokens=800, use_splits=True)
        self.assertEqual(res.winner.name, "concise-tuned")
        self.assertEqual(res.pass_rate, 1.0)
        self.assertEqual(res.test_pass_rate, 1.0)
        self.assertFalse(seen_test_for_baseline, "losing candidates must never touch the held-out test set")
        self.assertIn("--- a/harness.config.json", res.proposed_diff)
        self.assertIn('+  "name": "concise-tuned"', res.proposed_diff)


if __name__ == "__main__":
    unittest.main()
