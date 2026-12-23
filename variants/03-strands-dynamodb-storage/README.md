# Variant 03: Strands Single-Table DynamoDB + S3 Storage (Python)

Byte-oriented single-table storage adapter matching [`strands-dynamodb-storage`](https://pypi.org/project/strands-dynamodb-storage/):

- Single DynamoDB table (`PK = TENANT#<tenant_id>`, `SK = <path>`) storing session snapshots, long-term memory, transcripts, and offloaded context.
- Gzip compression, TTL expiration, multi-tenant key isolation, and automatic S3 offload for items over 350 KB.
- Runs unit tests offline with zero AWS credentials; install `.[aws]` to wire `DynamoDBStorage` directly into `strands.session.SnapshotSessionManager`.

```bash
python3 -m unittest discover -s variants/03-strands-dynamodb-storage/tests -v
```
