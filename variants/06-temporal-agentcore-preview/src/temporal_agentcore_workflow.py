"""Temporal workflow + activity pattern for Amazon Bedrock AgentCore Runtime (pre-release).

Note: Temporal documentation lists Amazon Bedrock AgentCore Runtime worker hosting as
pre-release. Keep side effects strictly inside activities, keep workflow orchestration
deterministic, and use signals/updates for long-lived human-in-the-loop approvals.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable


@dataclass(frozen=True)
class AgentCoreWorkerConfig:
    task_queue: str = "agent-durable-queue"
    namespace: str = "default"
    agentcore_runtime_arn: str = ""
    prerelease_acknowledged: bool = True


@dataclass(frozen=True)
class ApprovalSignal:
    approved: bool
    decided_by: str
    note: str = ""


@dataclass
class AgentWorkflowState:
    task_id: str
    phase: str = "initialized"
    planned_action: str | None = None
    approval: ApprovalSignal | None = None
    tool_result: dict[str, Any] | None = None
    history: list[str] = field(default_factory=list)


class DurableAgentTemporalWorkflow:
    """Framework-neutral workflow state machine matching Temporal workflow/signal/activity semantics."""

    def __init__(
        self,
        *,
        plan_activity: Callable[[str], Awaitable[dict[str, Any]]],
        execute_activity: Callable[[str, dict[str, Any]], Awaitable[dict[str, Any]]],
    ) -> None:
        self._plan_activity = plan_activity
        self._execute_activity = execute_activity
        self._approval_event = asyncio.Event()
        self.state = AgentWorkflowState(task_id="")

    def signal_approval(self, signal: ApprovalSignal) -> None:
        """Temporal @workflow.signal handler for HITL approval."""
        self.state.approval = signal
        self.state.history.append(f"signal:approval:{'approved' if signal.approved else 'rejected'}")
        self._approval_event.set()

    def query_status(self) -> dict[str, Any]:
        """Temporal @workflow.query handler for live operator inspection."""
        return {
            "task_id": self.state.task_id,
            "phase": self.state.phase,
            "planned_action": self.state.planned_action,
            "history": list(self.state.history),
        }

    async def run(self, task_id: str, prompt: str, *, require_approval: bool = True) -> dict[str, Any]:
        self.state = AgentWorkflowState(task_id=task_id, phase="planning")
        self.state.history.append("activity:plan")
        plan = await self._plan_activity(prompt)
        self.state.planned_action = str(plan["action"])

        if require_approval:
            self.state.phase = "awaiting_approval"
            await self._approval_event.wait()
            assert self.state.approval is not None
            if not self.state.approval.approved:
                self.state.phase = "rejected"
                return {
                    "task_id": task_id,
                    "status": "rejected",
                    "decided_by": self.state.approval.decided_by,
                    "note": self.state.approval.note,
                }

        self.state.phase = "executing"
        self.state.history.append("activity:execute")
        result = await self._execute_activity(self.state.planned_action, plan.get("params") or {})
        self.state.tool_result = result
        self.state.phase = "completed"
        return {
            "task_id": task_id,
            "status": "completed",
            "action": self.state.planned_action,
            "result": result,
            "history": list(self.state.history),
        }
