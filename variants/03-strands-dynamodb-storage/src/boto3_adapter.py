"""Real boto3 DynamoDB + S3 adapters for StrandsDynamoDBStorageAdapter.

Works identically against:
- Moto HTTP emulator (`endpoint_url="http://127.0.0.1:<port>"`)
- LocalStack (`endpoint_url="http://127.0.0.1:4566"`)
- Live AWS (`endpoint_url=None`, `region_name="us-east-1"`)
"""

from __future__ import annotations

from typing import Any

import boto3
from boto3.dynamodb.conditions import Key
from botocore.exceptions import ClientError


class Boto3TableClient:
    """Real DynamoDB single-table client implementing TableClient + atomic conditional claim."""

    def __init__(
        self,
        table_name: str,
        *,
        endpoint_url: str | None = None,
        region_name: str = "us-east-1",
    ) -> None:
        self.table_name = table_name
        self._resource = boto3.resource("dynamodb", endpoint_url=endpoint_url, region_name=region_name)
        self._client = boto3.client("dynamodb", endpoint_url=endpoint_url, region_name=region_name)
        self._table = self._resource.Table(table_name)

    def ensure_table(self) -> None:
        try:
            self._client.describe_table(TableName=self.table_name)
            return
        except ClientError as exc:
            if exc.response["Error"]["Code"] != "ResourceNotFoundException":
                raise
        self._client.create_table(
            TableName=self.table_name,
            KeySchema=[
                {"AttributeName": "pk", "KeyType": "HASH"},
                {"AttributeName": "sk", "KeyType": "RANGE"},
            ],
            AttributeDefinitions=[
                {"AttributeName": "pk", "AttributeType": "S"},
                {"AttributeName": "sk", "AttributeType": "S"},
            ],
            BillingMode="PAY_PER_REQUEST",
        )
        waiter = self._client.get_waiter("table_exists")
        waiter.wait(TableName=self.table_name)
        self._client.update_time_to_live(
            TableName=self.table_name,
            TimeToLiveSpecification={"Enabled": True, "AttributeName": "ttl"},
        )

    def put_item(self, item: dict[str, Any]) -> None:
        self._table.put_item(Item=item)

    def get_item(self, pk: str, sk: str) -> dict[str, Any] | None:
        resp = self._table.get_item(Key={"pk": pk, "sk": sk})
        item = resp.get("Item")
        return dict(item) if item is not None else None

    def delete_item(self, pk: str, sk: str) -> None:
        self._table.delete_item(Key={"pk": pk, "sk": sk})

    def query_prefix(self, pk: str, sk_prefix: str) -> list[dict[str, Any]]:
        if sk_prefix:
            expr = Key("pk").eq(pk) & Key("sk").begins_with(sk_prefix)
        else:
            expr = Key("pk").eq(pk)
        items: list[dict[str, Any]] = []
        resp = self._table.query(KeyConditionExpression=expr)
        items.extend(dict(row) for row in resp.get("Items", []))
        while "LastEvaluatedKey" in resp:
            resp = self._table.query(
                KeyConditionExpression=expr,
                ExclusiveStartKey=resp["LastEvaluatedKey"],
            )
            items.extend(dict(row) for row in resp.get("Items", []))
        return items

    def seed_approved_run(self, run_id: str, trace_id: str) -> None:
        self._table.put_item(
            Item={
                "pk": f"RUN#{run_id}",
                "sk": "STATE",
                "run_id": run_id,
                "trace_id": trace_id,
                "status": "approved",
            }
        )

    def try_conditional_claim(self, run_id: str, spot_id: str) -> dict[str, Any]:
        """Atomic DynamoDB conditional claim (Scenario 7).

        Raises ClientError(ConditionalCheckFailedException) when another Spot already claimed
        the run or the run is not in `approved` status.
        """
        resp = self._table.update_item(
            Key={"pk": f"RUN#{run_id}", "sk": "STATE"},
            UpdateExpression="SET #s = :claimed, claimed_by = :spot",
            ConditionExpression="attribute_exists(pk) AND #s = :approved AND attribute_not_exists(claimed_by)",
            ExpressionAttributeNames={"#s": "status"},
            ExpressionAttributeValues={
                ":approved": "approved",
                ":claimed": "claimed",
                ":spot": spot_id,
            },
            ReturnValues="ALL_NEW",
        )
        return dict(resp["Attributes"])


class Boto3BlobClient:
    """Real S3 client implementing BlobClient for >350 KB compressed payload offload."""

    def __init__(
        self,
        bucket_name: str,
        *,
        endpoint_url: str | None = None,
        region_name: str = "us-east-1",
    ) -> None:
        self.bucket_name = bucket_name
        self.region_name = region_name
        self._client = boto3.client("s3", endpoint_url=endpoint_url, region_name=region_name)

    def ensure_bucket(self) -> None:
        try:
            self._client.head_bucket(Bucket=self.bucket_name)
            return
        except ClientError:
            pass
        if self.region_name == "us-east-1":
            self._client.create_bucket(Bucket=self.bucket_name)
        else:
            self._client.create_bucket(
                Bucket=self.bucket_name,
                CreateBucketConfiguration={"LocationConstraint": self.region_name},
            )

    def put_bytes(self, key: str, data: bytes) -> str:
        self._client.put_object(Bucket=self.bucket_name, Key=key, Body=data)
        return f"s3://{self.bucket_name}/{key}"

    def get_bytes(self, key: str) -> bytes | None:
        try:
            resp = self._client.get_object(Bucket=self.bucket_name, Key=key)
            return resp["Body"].read()
        except ClientError as exc:
            if exc.response["Error"]["Code"] in ("NoSuchKey", "404"):
                return None
            raise

    def delete_bytes(self, key: str) -> None:
        self._client.delete_object(Bucket=self.bucket_name, Key=key)
