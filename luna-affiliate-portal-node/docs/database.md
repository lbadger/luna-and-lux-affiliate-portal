# DynamoDB storage and AWS migration

The portal uses the AWS SDK v3 DynamoDB document client. There is no SQL driver or SQL database dependency. The same item format and repository run against DynamoDB Local and AWS DynamoDB.

## Current local deployment

`compose.override.yaml` starts a pinned DynamoDB Local image on an internal Docker network. Its data lives in the named `dynamodb_data` volume. Port 8000 is not published; only init, web and worker can reach it. `docker compose down` preserves the volume; **do not use `down -v`** unless you intentionally want to erase the portal database.

Local configuration:

```dotenv
DYNAMODB_LOCAL=true
DYNAMODB_ENDPOINT=http://dynamodb:8000
DYNAMODB_TABLE=luna-affiliates
AWS_REGION=us-east-1
```

Local mode explicitly supplies dummy SDK credentials, so no AWS account or real AWS secrets are needed. AWS mode ignores the local endpoint and uses the standard SDK credential provider chain. A custom endpoint without local mode is rejected. Keep the local service private: DynamoDB Local does not enforce AWS IAM authentication and is intended for local development/testing, not the availability and durability guarantees of the hosted service.

## Data layout and consistency

One table uses string partition and sort keys `pk` and `sk`. Each application collection has `pk=<collection>`, one `sk=META` item containing its revision and numeric ID counter, and one `sk=ROW#<id>` item per document. Application fields are stored in `data`.

The repository provides the filtering, joins and reporting operations used by the portal over paginated, strongly consistent DynamoDB **Query** requests. It does not execute SQL. A transaction records collection revisions, validates unique fields and references, then commits document changes and revision conditions in one `TransactWriteItems` request. Concurrent changes retry the whole transaction. A failed business operation is checked against its read revisions before its error is returned. This protects invitations, identities, rate limits, webhook deduplication, refunds and payout records across separate web/worker processes.

Payouts contain an immutable list of settled commission entry IDs. The ledger read view derives `payout_id` from these manifests; the original commission documents are not rewritten. Consequently a payout covering more than 100 entries does not require more than 100 writes. Refunds append adjustment entries. No operation sends money.

DynamoDB's transaction limits still apply: at most 100 actions and 4 MB per transaction, and 400 KB per item. The repository rejects oversized operations before submitting writes, with conservative payload limits. Payout manifests are bounded by item size; they must never be split into non-atomic writes. Cleanup works in bounded pages. Authentication checks expiration in the application; correctness does not depend on asynchronous DynamoDB TTL deletion.

This first deployment favors correctness for a small affiliate program. Collection queries load the collection before applying filters, and collection revisions serialize concurrent changes within it. This is not a high-volume access pattern: add purpose-built partition keys/indexes and scoped transaction guards before substantially scaling click traffic, sessions or order history. No claim is made that moving to AWS alone removes those throughput/cost limitations.

## Backups

Run on the server from the application directory:

```sh
sudo sh scripts/backup.sh
```

The helper stops web and worker, exports a consistent JSON snapshot (including ID counters), records a SHA-256 checksum, and restarts only the services that were previously running. Backups use mode 0600 under `backups/`. Keep an off-server copy and a **separate secure copy of `.env`**, especially `DATA_ENCRYPTION_KEY`. The database cannot decrypt payout details or MFA without that original key.

Restoration requires an empty destination, trusted backup, and all writers stopped. It will not replace an existing table. A failed restore can leave partial data: keep writers stopped and use a new empty destination for the retry.

```sh
sudo docker compose stop web worker
# Configure the empty destination in .env, retaining application secrets.
sudo docker compose run --rm --no-deps -T web node scripts/database-transfer.ts restore --confirm-empty --writers-stopped < backups/YOUR-BACKUP.json
sudo docker compose up -d web worker
```

Restoration verifies counts and canonical item content after import. Separately verify logins, decrypted profiles, balances, payout references and worker state.

## Move to AWS DynamoDB

1. Choose the AWS account and region. Provision a dedicated on-demand table with string keys `pk` and `sk`; enable point-in-time recovery. The bootstrap CLI can create the base table if its IAM role has permission, but does not enable AWS backup policies automatically.
2. Grant the runtime only the required table permissions: `GetItem`, `Query`, `PutItem`, `DeleteItem`, and `ConditionCheckItem` (the underlying actions authorized within transactions); setup additionally needs `DescribeTable` and `CreateTable` if creating it. Backup/restore tooling additionally needs `Scan` and `PutItem`. Restrict resources to the chosen table ARN. See [AWS transaction IAM permissions](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/transaction-apis-iam.html). Tests must never run against AWS.
3. Arrange AWS credentials using an appropriate IAM role or the SDK provider chain. Do not use the local dummy credentials in AWS mode, commit access keys, or copy an unrelated application's credentials.
4. Stop all local writers and run a final snapshot. Keep them stopped throughout export, import and validation. Back up the encryption key separately.
5. Configure `DYNAMODB_LOCAL=false`, clear `DYNAMODB_ENDPOINT`, and set `AWS_REGION` and `DYNAMODB_TABLE` for AWS. Use `docker compose -f compose.yaml ...` to omit the local override; provide runtime credentials through a private deployment override or role. Merely changing the endpoint does **not** copy data.
6. Restore into the empty AWS table using the helper and `docker compose -f compose.yaml run ...`. Compare snapshot contents, record counts, unpaid/paid balances, and encrypted data. Restart web and worker only after validation.
7. Keep the local volume and snapshot as a rollback checkpoint. Once new AWS writes exist, switching back to the old local copy would lose them; stop writes and reconcile/export the latest data before any rollback.

Public hostname, port 3000, Shopify integration, and application encryption keys remain the same.

## Tests

Tests require real DynamoDB Local. Each Node test process creates a dedicated `luna-test-<pid>` table and deletes only that generated local table on completion. The default `npm test` endpoint is `http://127.0.0.1:18000`; it must be an isolated test container, not production storage.

```sh
docker run --rm --name luna-dynamodb-test -p 127.0.0.1:18000:8000 amazon/dynamodb-local -jar DynamoDBLocal.jar -inMemory -sharedDb
npm ci
npm test
npm run build
```

The suite tests routes, authorization, accounting, simultaneous writes from independent SDK clients, query pagination beyond 1 MB, transaction rollback, payouts over 100 entries, and portable backup restoration. Shopify network responses remain mocked until production app credentials are configured.
