"""Strands Evals-aligned evaluation & harness optimization module.

Implements:
1. TrajectoryEvaluator (`exact`, `in_order`, `any_order` tool-call sequence scoring).
2. OpenTelemetry (OTel) span extraction so any agent framework emitting OTel traces
   (Strands, Projecto SDK, LangGraph, OpenAI Agents SDK) feeds the evaluator directly.
3. OutcomeReceipt validation enforcing independent verification (`builder != verifier`).
4. Train / Val / Test split + budget-constrained HarnessOptimizer that outputs
   reviewable unified diffs (human-in-the-loop gated, never auto-applied).
"""

from __future__ import annotations

import difflib
import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Literal

TrajectoryMode = Literal["exact", "in_order", "any_order"]


@dataclass(frozen=True)
class EvalCase:
    case_id: str
    prompt: str
    expected_contains: list[str] = field(default_factory=list)
    expected_tools: list[str] = field(default_factory=list)
    trajectory_mode: TrajectoryMode = "in_order"
    max_tokens: int | None = None


@dataclass(frozen=True)
class AgentRunTrace:
    output: str
    tools_called: list[str]
    tokens_used: int
    cost_usd: float


@dataclass(frozen=True)
class OtelSpan:
    trace_id: str
    span_id: str
    name: str
    status: str
    start_time_unix_ms: int
    end_time_unix_ms: int
    attributes: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class EvalScore:
    case_id: str
    passed: bool
    output_passed: bool
    trajectory_score: float
    trajectory_passed: bool
    within_budget: bool
    reason: str


@dataclass(frozen=True)
class OutcomeReceipt:
    task_id: str
    harness: str
    model: str
    builder: str
    verifier: str
    passed_first_try: bool
    accepted: bool
    tokens: int
    cost_usd: float

    def __post_init__(self) -> None:
        if not self.builder.strip() or not self.verifier.strip():
            raise ValueError("builder and verifier must be non-empty")
        if self.builder.strip().lower() == self.verifier.strip().lower():
            raise ValueError(f"OutcomeReceipt requires builder != verifier (got {self.builder!r})")


def load_jsonl_dataset(path: str | Path) -> list[EvalCase]:
    cases: list[EvalCase] = []
    for line in Path(path).read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        row = json.loads(line)
        traj = row.get("expectedTrajectory") or {}
        cases.append(
            EvalCase(
                case_id=row["id"],
                prompt=row["prompt"],
                expected_contains=list(row.get("expectedContains") or []),
                expected_tools=list(traj.get("tools") or []),
                trajectory_mode=traj.get("mode", "in_order"),
                max_tokens=row.get("maxTokens"),
            )
        )
    return cases


def extract_trajectory_from_otel_spans(spans: list[OtelSpan]) -> list[str]:
    """Extract ordered tool-call sequence from OpenTelemetry spans emitted by any harness."""
    tool_spans = [
        s
        for s in spans
        if s.name.startswith("tool.") or "gen_ai.tool.name" in s.attributes or "tool.name" in s.attributes
    ]
    tool_spans.sort(key=lambda s: (s.start_time_unix_ms, int(s.attributes.get("tool.index", 0))))
    ordered: list[str] = []
    for span in tool_spans:
        tool_name = (
            span.attributes.get("gen_ai.tool.name")
            or span.attributes.get("tool.name")
            or span.name.removeprefix("tool.")
        )
        if tool_name:
            ordered.append(str(tool_name))
    return ordered


def split_dataset(
    cases: list[EvalCase],
    *,
    train_ratio: float = 0.5,
    val_ratio: float = 0.25,
) -> tuple[list[EvalCase], list[EvalCase], list[EvalCase]]:
    """Deterministic train / val / test split to prevent harness overfitting."""
    if len(cases) < 3:
        raise ValueError("Need at least 3 EvalCases for a disjoint train/val/test split")
    n = len(cases)
    train_end = max(1, int(n * train_ratio))
    val_end = max(train_end + 1, min(n - 1, train_end + max(1, int(n * val_ratio))))
    return cases[:train_end], cases[train_end:val_end], cases[val_end:]


def evaluate_trajectory(
    actual_tools: list[str],
    expected_tools: list[str],
    mode: TrajectoryMode = "in_order",
) -> tuple[bool, float, str]:
    if not expected_tools:
        return True, 1.0, "no trajectory expectation"
    if mode == "exact":
        ok = actual_tools == expected_tools
        return ok, (1.0 if ok else 0.0), "exact match" if ok else f"expected {expected_tools}, got {actual_tools}"
    if mode == "in_order":
        cursor = 0
        for tool in actual_tools:
            if cursor < len(expected_tools) and tool == expected_tools[cursor]:
                cursor += 1
        score = cursor / len(expected_tools)
        ok = cursor == len(expected_tools)
        return ok, score, f"matched {cursor}/{len(expected_tools)} tools in order"
    actual_set = set(actual_tools)
    hits = sum(1 for t in expected_tools if t in actual_set)
    score = hits / len(expected_tools)
    ok = hits == len(expected_tools)
    return ok, score, f"matched {hits}/{len(expected_tools)} tools (any order)"


def evaluate_case(case: EvalCase, trace: AgentRunTrace) -> EvalScore:
    lower_out = trace.output.lower()
    output_passed = all(token.lower() in lower_out for token in case.expected_contains)
    traj_passed, traj_score, traj_reason = evaluate_trajectory(
        trace.tools_called, case.expected_tools, case.trajectory_mode
    )
    within_budget = case.max_tokens is None or trace.tokens_used <= case.max_tokens
    passed = output_passed and traj_passed and within_budget
    reasons: list[str] = []
    if not output_passed:
        reasons.append("missing expected output substrings")
    if not traj_passed:
        reasons.append(traj_reason)
    if not within_budget:
        reasons.append(f"tokens {trace.tokens_used} > max {case.max_tokens}")
    return EvalScore(
        case_id=case.case_id,
        passed=passed,
        output_passed=output_passed,
        trajectory_score=traj_score,
        trajectory_passed=traj_passed,
        within_budget=within_budget,
        reason="; ".join(reasons) if reasons else "pass",
    )


@dataclass(frozen=True)
class HarnessCandidate:
    name: str
    system_prompt: str
    max_context_messages: int
    reasoning_effort: str = "medium"

    def to_config_text(self) -> str:
        return json.dumps(
            {
                "name": self.name,
                "system_prompt": self.system_prompt,
                "max_context_messages": self.max_context_messages,
                "reasoning_effort": self.reasoning_effort,
            },
            indent=2,
            sort_keys=True,
        ) + "\n"


def render_harness_diff(baseline: HarnessCandidate, proposed: HarnessCandidate) -> str:
    """Produces a reviewable unified diff for human-in-the-loop PR approval."""
    lines = difflib.unified_diff(
        baseline.to_config_text().splitlines(keepends=True),
        proposed.to_config_text().splitlines(keepends=True),
        fromfile="a/harness.config.json",
        tofile="b/harness.config.json",
    )
    return "".join(lines)


@dataclass(frozen=True)
class OptimizationResult:
    winner: HarnessCandidate
    pass_rate: float
    avg_tokens: float
    test_pass_rate: float | None
    proposed_diff: str
    leaderboard: list[dict[str, Any]]


def _score_candidate(
    candidate: HarnessCandidate,
    cases: list[EvalCase],
    runner: Callable[[HarnessCandidate, EvalCase], AgentRunTrace],
) -> tuple[float, float]:
    scores: list[EvalScore] = []
    total_tokens = 0
    for case in cases:
        trace = runner(candidate, case)
        total_tokens += trace.tokens_used
        scores.append(evaluate_case(case, trace))
    pass_rate = sum(1 for s in scores if s.passed) / max(1, len(scores))
    avg_tokens = total_tokens / max(1, len(scores))
    return pass_rate, avg_tokens


def optimize_harness(
    candidates: list[HarnessCandidate],
    cases: list[EvalCase],
    runner: Callable[[HarnessCandidate, EvalCase], AgentRunTrace],
    *,
    max_avg_tokens: int | None = None,
    use_splits: bool = False,
) -> OptimizationResult:
    """Selects highest pass-rate harness candidate within token budget and emits a reviewable diff.

    When `use_splits=True`, tunes/selects strictly on train+val cases and measures final
    generalization cleanly on the held-out test set.
    """
    if not candidates:
        raise ValueError("At least one HarnessCandidate is required")

    baseline = candidates[0]
    if use_splits:
        train_cases, val_cases, test_cases = split_dataset(cases)
        selection_cases = train_cases + val_cases
    else:
        selection_cases = cases
        test_cases = []

    scored: list[tuple[HarnessCandidate, float, float]] = []
    leaderboard: list[dict[str, Any]] = []

    for candidate in candidates:
        pass_rate, avg_tokens = _score_candidate(candidate, selection_cases, runner)
        eligible = max_avg_tokens is None or avg_tokens <= max_avg_tokens
        leaderboard.append(
            {
                "candidate": candidate.name,
                "pass_rate": round(pass_rate, 4),
                "avg_tokens": round(avg_tokens, 1),
                "eligible": eligible,
            }
        )
        if eligible:
            scored.append((candidate, pass_rate, avg_tokens))

    if not scored:
        raise RuntimeError("No harness candidate satisfied max_avg_tokens budget")

    scored.sort(key=lambda row: (-row[1], row[2]))
    winner, best_rate, best_tokens = scored[0]

    test_pass_rate: float | None = None
    if test_cases:
        test_pass_rate, _ = _score_candidate(winner, test_cases, runner)

    return OptimizationResult(
        winner=winner,
        pass_rate=best_rate,
        avg_tokens=best_tokens,
        test_pass_rate=test_pass_rate,
        proposed_diff=render_harness_diff(baseline, winner),
        leaderboard=leaderboard,
    )
