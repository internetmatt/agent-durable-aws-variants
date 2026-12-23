import asyncio
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

from temporal_agentcore_workflow import (  # noqa: E402
    ApprovalSignal,
    DurableAgentTemporalWorkflow,
)


class TestTemporalAgentCoreWorkflow(unittest.TestCase):
    def test_workflow_waits_for_hitl_signal_then_executes_activity(self) -> None:
        async def plan_activity(prompt: str) -> dict:
            return {"action": "infra.scale", "params": {"replicas": 3, "prompt": prompt}}

        async def execute_activity(action: str, params: dict) -> dict:
            return {"action": action, "applied": True, "replicas": params["replicas"]}

        async def run_scenario() -> dict:
            wf = DurableAgentTemporalWorkflow(
                plan_activity=plan_activity,
                execute_activity=execute_activity,
            )
            task = asyncio.create_task(wf.run("wf-1", "Scale worker pool to 3", require_approval=True))
            await asyncio.sleep(0.01)
            self.assertEqual(wf.query_status()["phase"], "awaiting_approval")

            wf.signal_approval(ApprovalSignal(approved=True, decided_by="operator@example.com"))
            return await task

        outcome = asyncio.run(run_scenario())
        self.assertEqual(outcome["status"], "completed")
        self.assertEqual(outcome["result"]["replicas"], 3)
        self.assertEqual(outcome["history"], ["activity:plan", "signal:approval:approved", "activity:execute"])


if __name__ == "__main__":
    unittest.main()
