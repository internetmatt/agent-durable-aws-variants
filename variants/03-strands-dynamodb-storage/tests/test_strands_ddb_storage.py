import asyncio
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

from strands_ddb_storage import (  # noqa: E402
    InMemoryBlobClient,
    InMemoryTableClient,
    StorageConfig,
    StrandsDynamoDBStorageAdapter,
)


class TestStrandsDynamoDBStorage(unittest.TestCase):
    def test_inline_snapshot_and_multi_tenant_isolation(self) -> None:
        table = InMemoryTableClient()
        blobs = InMemoryBlobClient()
        tenant_a = StrandsDynamoDBStorageAdapter(table, blobs, StorageConfig(tenant_id="tenant-a"))
        tenant_b = StrandsDynamoDBStorageAdapter(table, blobs, StorageConfig(tenant_id="tenant-b"))

        meta = asyncio.run(tenant_a.save_session_snapshot("s1", {"turn": 3, "facts": ["aws"]}))
        self.assertEqual(meta["storage_tier"], "dynamodb")
        self.assertEqual(asyncio.run(tenant_a.load_session_snapshot("s1")), {"turn": 3, "facts": ["aws"]})
        self.assertIsNone(asyncio.run(tenant_b.load_session_snapshot("s1")))
        self.assertEqual(asyncio.run(tenant_a.list("sessions/")), ["sessions/s1/snapshot.json"])

    def test_large_payload_offloads_to_s3_with_gzip(self) -> None:
        table = InMemoryTableClient()
        blobs = InMemoryBlobClient(bucket="offload-bucket")
        storage = StrandsDynamoDBStorageAdapter(
            table,
            blobs,
            StorageConfig(tenant_id="acme", offload_threshold_bytes=128, compress=True),
        )

        # Incompressible-ish bytes large enough to exceed 128-byte compressed threshold
        big_payload = os.urandom(512)
        meta = asyncio.run(storage.write("transcripts/t1.bin", big_payload))
        self.assertEqual(meta["storage_tier"], "s3")
        self.assertTrue(meta["s3_uri"].startswith("s3://offload-bucket/acme/"))
        self.assertEqual(asyncio.run(storage.read("transcripts/t1.bin")), big_payload)

        asyncio.run(storage.delete("transcripts/t1.bin"))
        self.assertIsNone(asyncio.run(storage.read("transcripts/t1.bin")))


if __name__ == "__main__":
    unittest.main()
