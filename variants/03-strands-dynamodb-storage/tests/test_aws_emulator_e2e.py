"""End-to-end tests against a real AWS HTTP wire-protocol emulator (Moto ThreadedMotoServer).

Speaks real boto3 HTTP calls for DynamoDB CreateTable/TTL/Query/UpdateItem(ConditionExpression)
and S3 CreateBucket/PutObject/HeadObject/GetObject/DeleteObject.
The exact same adapter works against LocalStack (`http://127.0.0.1:4566`) or live AWS.
"""

from __future__ import annotations

import asyncio
import importlib.util
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

HAS_EMULATOR = (
    importlib.util.find_spec("boto3") is not None
    and importlib.util.find_spec("moto") is not None
)


@unittest.skipUnless(HAS_EMULATOR, "Install boto3 and moto[dynamodb,s3,server] to run AWS emulator E2E tests")
class TestAwsEmulatorE2E(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        os.environ.setdefault("AWS_ACCESS_KEY_ID", "testing")
        os.environ.setdefault("AWS_SECRET_ACCESS_KEY", "testing")
        os.environ.setdefault("AWS_SECURITY_TOKEN", "testing")
        os.environ.setdefault("AWS_SESSION_TOKEN", "testing")
        os.environ.setdefault("AWS_DEFAULT_REGION", "us-east-1")

        from moto.server import ThreadedMotoServer

        cls._server = ThreadedMotoServer(ip_address="127.0.0.1", port=0)
        cls._server.start()
        _, port = cls._server.get_host_and_port()
        cls.endpoint_url = f"http://127.0.0.1:{port}"

    @classmethod
    def tearDownClass(cls) -> None:
        cls._server.stop()

    def test_real_dynamodb_and_s3_inline_tenant_isolation_and_large_offload(self) -> None:
        import boto3
        from botocore.exceptions import ClientError

        from boto3_adapter import Boto3BlobClient, Boto3TableClient
        from strands_ddb_storage import StorageConfig, StrandsDynamoDBStorageAdapter

        table = Boto3TableClient("strands-e2e-table", endpoint_url=self.endpoint_url)
        blobs = Boto3BlobClient("strands-e2e-offload", endpoint_url=self.endpoint_url)
        table.ensure_table()
        blobs.ensure_bucket()

        tenant_a = StrandsDynamoDBStorageAdapter(table, blobs, StorageConfig(tenant_id="tenant-a"))
        tenant_b = StrandsDynamoDBStorageAdapter(table, blobs, StorageConfig(tenant_id="tenant-b"))

        # 1. Inline snapshot + multi-tenant isolation over real DynamoDB Query
        snap_meta = asyncio.run(tenant_a.save_session_snapshot("s1", {"turn": 4, "mode": "durable"}))
        self.assertEqual(snap_meta["storage_tier"], "dynamodb")
        self.assertEqual(asyncio.run(tenant_a.load_session_snapshot("s1")), {"turn": 4, "mode": "durable"})
        self.assertIsNone(asyncio.run(tenant_b.load_session_snapshot("s1")))
        self.assertEqual(asyncio.run(tenant_a.list("sessions/")), ["sessions/s1/snapshot.json"])

        # 2. >350 KB incompressible payload -> gzip + automatic offload to real emulated S3
        big_payload = os.urandom(400 * 1024)
        big_meta = asyncio.run(tenant_a.write("transcripts/large.bin", big_payload))
        self.assertEqual(big_meta["storage_tier"], "s3")
        s3_client = boto3.client("s3", endpoint_url=self.endpoint_url, region_name="us-east-1")
        head = s3_client.head_object(Bucket="strands-e2e-offload", Key=big_meta["s3_key"])
        self.assertGreater(head["ContentLength"], 350 * 1024)
        self.assertEqual(asyncio.run(tenant_a.read("transcripts/large.bin")), big_payload)

        # 3. Clean delete removes both S3 object and DynamoDB item
        asyncio.run(tenant_a.delete("transcripts/large.bin"))
        self.assertIsNone(asyncio.run(tenant_a.read("transcripts/large.bin")))
        with self.assertRaises(ClientError):
            s3_client.head_object(Bucket="strands-e2e-offload", Key=big_meta["s3_key"])

    def test_scenario_7_real_dynamodb_conditional_claim_race(self) -> None:
        from botocore.exceptions import ClientError

        from boto3_adapter import Boto3TableClient

        table = Boto3TableClient("factory-claims-e2e", endpoint_url=self.endpoint_url)
        table.ensure_table()
        table.seed_approved_run("run-42", "tr-42")

        claimed = table.try_conditional_claim("run-42", "spot-alpha")
        self.assertEqual(claimed["status"], "claimed")
        self.assertEqual(claimed["claimed_by"], "spot-alpha")

        with self.assertRaises(ClientError) as ctx:
            table.try_conditional_claim("run-42", "spot-beta")
        self.assertEqual(ctx.exception.response["Error"]["Code"], "ConditionalCheckFailedException")


if __name__ == "__main__":
    unittest.main()
