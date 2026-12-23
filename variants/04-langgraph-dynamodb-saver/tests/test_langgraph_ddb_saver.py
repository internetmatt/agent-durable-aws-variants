import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

from langgraph_ddb_saver import DynamoDBSaverReference  # noqa: E402


class TestLangGraphDynamoDBSaver(unittest.TestCase):
    def test_hitl_interrupt_resume_and_time_travel(self) -> None:
        saver = DynamoDBSaverReference()
        cp1 = saver.put("thread-1", {"messages": ["plan"], "approved": False}, step=1, status="interrupted")
        self.assertEqual(cp1.storage_tier, "dynamodb")

        # Human approves -> resume from cp1
        cp2 = saver.fork_from("thread-1", cp1.checkpoint_id, {"approved": True, "messages": ["plan", "applied"]})
        self.assertEqual(cp2.parent_checkpoint_id, cp1.checkpoint_id)
        self.assertEqual(cp2.step, 2)

        # Time-travel back to cp1 to explore an alternative branch
        cp_alt = saver.fork_from("thread-1", cp1.checkpoint_id, {"approved": False, "messages": ["plan", "dry-run"]})
        self.assertEqual(cp_alt.parent_checkpoint_id, cp1.checkpoint_id)
        self.assertEqual(len(saver.list_history("thread-1")), 3)

        _, restored = saver.get("thread-1", cp1.checkpoint_id)  # type: ignore[misc]
        self.assertEqual(restored["approved"], False)

    def test_large_checkpoint_offloads_to_s3(self) -> None:
        saver = DynamoDBSaverReference(inline_limit_bytes=128)
        big_state = {"blobs": [os.urandom(32).hex() for _ in range(30)]}
        cp = saver.put("thread-big", big_state, step=1)
        self.assertEqual(cp.storage_tier, "s3")
        self.assertIsNotNone(cp.s3_key)
        _, restored = saver.get("thread-big", cp.checkpoint_id)  # type: ignore[misc]
        self.assertEqual(restored, big_state)


if __name__ == "__main__":
    unittest.main()
