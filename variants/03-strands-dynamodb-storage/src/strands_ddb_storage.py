"""Single-table DynamoDB + optional S3 offload backend aligned with strands-dynamodb-storage.

Stores session snapshots, long-term memories, transcripts, and offloaded context in one
DynamoDB table using multi-tenant prefixes (`tenant#<id>#<key>`), gzip compression,
TTL expiration, and automatic S3 offload for items exceeding the inline threshold (350 KB).
"""

from __future__ import annotations

import base64
import gzip
import hashlib
import json
import time
from dataclasses import dataclass
from typing import Any, Protocol


DEFAULT_OFFLOAD_THRESHOLD_BYTES = 350 * 1024


class TableClient(Protocol):
    def put_item(self, item: dict[str, Any]) -> None: ...
    def get_item(self, pk: str, sk: str) -> dict[str, Any] | None: ...
    def delete_item(self, pk: str, sk: str) -> None: ...
    def query_prefix(self, pk: str, sk_prefix: str) -> list[dict[str, Any]]: ...


class BlobClient(Protocol):
    def put_bytes(self, key: str, data: bytes) -> str: ...
    def get_bytes(self, key: str) -> bytes | None: ...
    def delete_bytes(self, key: str) -> None: ...


class InMemoryTableClient:
    """Offline test double matching the DynamoDB single-table PK/SK + TTL schema."""

    def __init__(self) -> None:
        self._items: dict[tuple[str, str], dict[str, Any]] = {}

    def put_item(self, item: dict[str, Any]) -> None:
        self._items[(item["pk"], item["sk"])] = dict(item)

    def get_item(self, pk: str, sk: str) -> dict[str, Any] | None:
        item = self._items.get((pk, sk))
        if item is None:
            return None
        ttl = item.get("ttl")
        if ttl is not None and ttl <= int(time.time()):
            return None
        return dict(item)

    def delete_item(self, pk: str, sk: str) -> None:
        self._items.pop((pk, sk), None)

    def query_prefix(self, pk: str, sk_prefix: str) -> list[dict[str, Any]]:
        now = int(time.time())
        results: list[dict[str, Any]] = []
        for (item_pk, item_sk), item in sorted(self._items.items()):
            if item_pk != pk or not item_sk.startswith(sk_prefix):
                continue
            ttl = item.get("ttl")
            if ttl is not None and ttl <= now:
                continue
            results.append(dict(item))
        return results


class InMemoryBlobClient:
    """Offline S3 double for >350 KB compressed payload offload."""

    def __init__(self, bucket: str = "agent-offload-local") -> None:
        self.bucket = bucket
        self._blobs: dict[str, bytes] = {}

    def put_bytes(self, key: str, data: bytes) -> str:
        self._blobs[key] = data
        return f"s3://{self.bucket}/{key}"

    def get_bytes(self, key: str) -> bytes | None:
        return self._blobs.get(key)

    def delete_bytes(self, key: str) -> None:
        self._blobs.pop(key, None)


@dataclass(frozen=True)
class StorageConfig:
    table_name: str = "strands-agent-storage"
    tenant_id: str = "default"
    ttl_seconds: int | None = 30 * 24 * 3600
    compress: bool = True
    offload_threshold_bytes: int = DEFAULT_OFFLOAD_THRESHOLD_BYTES


class StrandsDynamoDBStorageAdapter:
    """Byte-oriented storage API (`write`, `read`, `delete`, `list`) matching strands-dynamodb-storage."""

    def __init__(
        self,
        table: TableClient,
        blobs: BlobClient | None = None,
        config: StorageConfig | None = None,
    ) -> None:
        self._table = table
        self._blobs = blobs
        self._config = config or StorageConfig()

    @property
    def _pk(self) -> str:
        return f"TENANT#{self._config.tenant_id}"

    async def write(self, key: str, data: bytes, ttl_seconds: int | None = None) -> dict[str, Any]:
        digest = hashlib.sha256(data).hexdigest()
        encoded = gzip.compress(data) if self._config.compress else data
        effective_ttl = ttl_seconds if ttl_seconds is not None else self._config.ttl_seconds
        ttl_epoch = int(time.time()) + effective_ttl if effective_ttl is not None else None

        item: dict[str, Any] = {
            "pk": self._pk,
            "sk": key,
            "sha256": digest,
            "compressed": self._config.compress,
            "uncompressed_bytes": len(data),
            "stored_bytes": len(encoded),
            "updated_at": int(time.time()),
        }
        if ttl_epoch is not None:
            item["ttl"] = ttl_epoch

        if len(encoded) > self._config.offload_threshold_bytes:
            if self._blobs is None:
                raise ValueError(
                    f"Payload ({len(encoded)} bytes) exceeds inline DynamoDB threshold "
                    f"({self._config.offload_threshold_bytes} bytes) and no S3 offload client is configured"
                )
            s3_key = f"{self._config.tenant_id}/{key}/{digest}.bin"
            item["s3_key"] = s3_key
            item["s3_uri"] = self._blobs.put_bytes(s3_key, encoded)
            item["storage_tier"] = "s3"
        else:
            item["payload_b64"] = base64.b64encode(encoded).decode("ascii")
            item["storage_tier"] = "dynamodb"

        self._table.put_item(item)
        return item

    async def read(self, key: str) -> bytes | None:
        item = self._table.get_item(self._pk, key)
        if item is None:
            return None
        if item.get("storage_tier") == "s3":
            if self._blobs is None:
                raise RuntimeError("Item is offloaded to S3 but no blob client is attached")
            raw = self._blobs.get_bytes(item["s3_key"])
            if raw is None:
                return None
        else:
            raw = base64.b64decode(item["payload_b64"])
        return gzip.decompress(raw) if item.get("compressed") else raw

    async def delete(self, key: str) -> None:
        existing = self._table.get_item(self._pk, key)
        if existing and existing.get("storage_tier") == "s3" and self._blobs is not None:
            self._blobs.delete_bytes(existing["s3_key"])
        self._table.delete_item(self._pk, key)

    async def list(self, prefix: str = "") -> list[str]:
        rows = self._table.query_prefix(self._pk, prefix)
        return [row["sk"] for row in rows]

    async def save_session_snapshot(self, session_id: str, snapshot: dict[str, Any]) -> dict[str, Any]:
        payload = json.dumps(snapshot, sort_keys=True).encode("utf-8")
        return await self.write(f"sessions/{session_id}/snapshot.json", payload)

    async def load_session_snapshot(self, session_id: str) -> dict[str, Any] | None:
        raw = await self.read(f"sessions/{session_id}/snapshot.json")
        return json.loads(raw.decode("utf-8")) if raw is not None else None
