# audit-chain

Tamper-evident audit trail for Cloudflare Workers.

SHA-256 hash chaining with R2 durable storage and D1 indexing. Zero production dependencies -- uses only the Web Crypto API and Cloudflare bindings.

## Why Hash Chaining

Every audit record includes a SHA-256 hash computed from the previous record's hash concatenated with the current record's content. This means:

- **Tamper detection** -- modifying a record or deleting an interior record breaks chain verification. Persisted head/count anchors detect tail truncation.
- **Forensic integrity** -- the chain can be independently verified at any time.
- **Forensic evidence** -- proves record ordering and, when verified against caller-managed head/count anchors, completeness.

R2 is the durable source of truth. D1 is a searchable index. If D1 is wiped, the chain in R2 remains intact and verifiable. Configure an R2 bucket lock when records must also be protected from overwrite or deletion for a retention period.

## How It Works

```
Record 1                Record 2                Record 3
+-----------------+     +-----------------+     +-----------------+
| prev: GENESIS   |     | prev: hash_1    |     | prev: hash_2    |
| data: {...}     |---->| data: {...}     |---->| data: {...}     |
| hash: hash_1    |     | hash: hash_2    |     | hash: hash_3    |
+-----------------+     +-----------------+     +-----------------+

hash_N = SHA-256(prev_hash_bytes + JSON.stringify(record_data_bytes))
```

The genesis hash is 64 hex zeros (`000...000`). Each subsequent hash chains to the previous one. Verification recomputes every hash and confirms that the records form one connected, unbranched path from genesis to the terminal head.

## Quick Start

### 1. Install

```bash
npm install @stackbilt/audit-chain
```

### 2. Create the D1 table

Run the migration against your D1 database:

```bash
npx wrangler d1 execute YOUR_DB --remote --file=node_modules/@stackbilt/audit-chain/schema.sql
```

Or copy `schema.sql` into your migrations directory.

### 3. Configure bindings

In your `wrangler.toml`:

```toml
[[r2_buckets]]
binding = "AUDIT_BUCKET"
bucket_name = "your-audit-bucket"

[[d1_databases]]
binding = "AUDIT_DB"
database_name = "your-database"
database_id = "your-database-id"
```

### 4. Write records

```typescript
import { writeRecord, GENESIS_HASH } from '@stackbilt/audit-chain';
import type { AuditBindings } from '@stackbilt/audit-chain';

// Your chain head -- persist this (e.g., in a Durable Object or KV).
// Start with GENESIS_HASH for a new chain.
let chainHead = GENESIS_HASH;

const bindings: AuditBindings = {
  AUDIT_BUCKET: env.AUDIT_BUCKET,
  AUDIT_DB: env.AUDIT_DB,
};

const { record, newChainHead } = await writeRecord(bindings, {
  namespace: 'orders',
  chainHead,
  event_type: 'order.placed',
  actor: 'user:alice',
  payload: { order_id: 'ord_123', total: 99.99 },
  metadata: { ip: '203.0.113.1' },
});

chainHead = newChainHead;  // Persist this for the next write
```

### 5. Verify the chain

```typescript
import { verifyChain } from '@stackbilt/audit-chain';

const result = await verifyChain(bindings, 'orders', {
  expectedChainHead: chainHead,
});

if (!result.valid) {
  console.error(`Chain broken at record ${result.broken_at}: ${result.error}`);
}
```

### 6. Query the index

```typescript
import { queryIndex } from '@stackbilt/audit-chain';

const rows = await queryIndex(env.AUDIT_DB, {
  namespace: 'orders',
  event_type: 'order.placed',
  after: '2025-01-01T00:00:00Z',
  limit: 50,
});
```

## API Reference

### `writeRecord(bindings, opts)`

Write a new audit record to R2 and index it in D1.

| Parameter | Type | Description |
|-----------|------|-------------|
| `bindings` | `AuditBindings` | R2 bucket and D1 database bindings |
| `opts.namespace` | `string` | Chain namespace for isolation |
| `opts.chainHead` | `string` | Current chain head hash |
| `opts.event_type` | `string` | Application-defined event type |
| `opts.actor` | `string` | Who or what caused the event |
| `opts.payload` | `Record<string, unknown>` | Event data |
| `opts.metadata` | `Record<string, unknown>` | Optional metadata |

Returns `{ record: AuditRecord, newChainHead: string }`.

Throws if the namespace contains an unpaired surrogate, such as half an emoji, or if R2 or D1 writes fail. **If audit write fails, the audited action must not proceed.**

### `verifyChain(bindings, namespace)`

Verify the hash chain integrity for an entire namespace. Recomputes each hash, confirms that exactly one record starts at `GENESIS_HASH`, confirms that every non-genesis `prev_hash` points to an existing record, and rejects branches where multiple records share the same previous hash.

Optional third argument:

| Option | Type | Description |
|--------|------|-------------|
| `expectedChainHead` | `string` | Hash saved when the last record was written. Detects last records that were deleted or replaced. |
| `expectedRecordCount` | `number` | Count saved outside R2. A weaker check: detects missing records, but not a deleted last record that was replaced. |

**Pass `expectedChainHead` on every call.** Without it, a chain that lost its last records verifies as valid, and so does an empty namespace. Use the saved value, never one read back from R2: that only compares the chain with itself.

Returns `VerificationResult`:
- `valid: boolean` -- whether the chain is intact
- `record_count: number` -- total records checked
- `broken_at?: string` -- the record_id where the break was detected
- `error?: string` -- human-readable failure description

Throws if the chain can't be read in full: an R2 call fails, a listed record is gone, or an object isn't a valid audit record. That includes a record with a field `writeRecord` doesn't store, one stored under another record's key, and one whose JSON was reformatted, for example with added whitespace. The chain is then unverified. For a missing or invalid record, the error names its R2 key. Investigate it even if a retry succeeds: it may be a sign of tampering, and R2 no longer lists a deleted record.

This checks the records themselves. It doesn't check the D1 index, or the custom metadata that `writeRecord` sets on each R2 object.

### `getRecord(bindings, namespace, recordId)`

Retrieve a single record from R2 by namespace and record ID. Returns `AuditRecord | null`; a record ID containing `/` always returns `null`. Throws if the object isn't a valid audit record.

This doesn't check the record's hash, so an edited payload can be returned. Use `verifyChain()` to detect that.

### `getRecords(bindings, namespace)`

Retrieve all records for a namespace from R2, sorted by timestamp ascending. Returns `AuditRecord[]`. Throws rather than return a partial list. Like `getRecord`, it doesn't check hashes.

### `queryIndex(db, opts)`

Query the D1 index with filters.

| Parameter | Type | Description |
|-----------|------|-------------|
| `db` | `D1Database` | D1 database binding |
| `opts.namespace` | `string` | Required -- chain namespace |
| `opts.event_type` | `string` | Filter by event type |
| `opts.actor` | `string` | Filter by actor |
| `opts.after` | `string` | ISO 8601 lower bound |
| `opts.before` | `string` | ISO 8601 upper bound |
| `opts.limit` | `number` | Max results (default 100, max 1000) |
| `opts.offset` | `number` | Pagination offset |

Returns `AuditIndexRow[]`.

### `computeHash(prevHash, recordBytes)`

Low-level: compute a single SHA-256 chain link. You probably don't need this directly.

### `GENESIS_HASH`

The chain genesis sentinel: 64 hex zeros. Use this as the initial `chainHead` for a new chain.

## Integrations

### Evidence Engine

`@stackbilt/evidence-core` produces content quality decisions; `audit-chain` makes them provable. Together they form a verifiable content governance trail.

Evidence Engine does not just score content — it creates a verifiable trail of how content earned publish approval.

#### Usage Example

```typescript
import { validateEvidence } from '@stackbilt/evidence-core';
import { toAuditPayload } from '@stackbilt/evidence-core/audit';
import { writeRecord } from '@stackbilt/audit-chain';

const result = await validateEvidence({ content }, { policyVersion: 'google_march_2024_core' });
const record = toAuditPayload(result, {
  contentId,
  namespace: `tenant:${tenantId}:content:${contentId}`,
  contentHash: await sha256(content), // your own SHA-256 helper
});
// loadChainHead and saveChainHead are yours to supply. See Chain Head Management.
const chainHead = await loadChainHead(record.namespace);
const { newChainHead } = await writeRecord(bindings, { ...record, chainHead });
await saveChainHead(record.namespace, newChainHead);
```

#### Canonical Event Types

Evidence domain events for use in `event_type`:

- `evidence.validation.completed` — emitted by `toAuditPayload()` after validation runs
- `evidence.assets.merged` — emitted by `toAssetsAuditPayload()` when asset groups merge
- `evidence.validation.started` — consumer workflow: validation phase begins
- `evidence.gaps.detected` — consumer workflow: missing signals identified
- `evidence.redraft.completed` — consumer workflow: content revision finished
- `evidence.approval.granted` — consumer workflow: human or policy approves publish
- `evidence.publish.allowed` — consumer workflow: all gates clear, publish is permitted
- `evidence.publish.blocked` — consumer workflow: one or more gates failed

#### Canonical Namespace Patterns

Recommended namespace patterns for evidence trails:

- `content:{contentId}` — single piece of content
- `site:{siteId}:content:{contentId}` — content scoped to a site
- `tenant:{tenantId}:content:{contentId}` — multi-tenant organization

No direct dependency between the packages — consumers wire them at the application layer. See `audit-chain#2` for full event namespace specification.

## Examples

| Example | Description |
|---|---|
| [`examples/evidence-engine/`](examples/evidence-engine/) | Cloudflare Worker wiring audit-chain with `@stackbilt/evidence-core` for provable content governance |
| [`examples/evaluation-receipt/`](examples/evaluation-receipt/) | Verify an `@stackbilt/evals` EvaluationReceipt and seal its public-safe aggregate in a one-record audit namespace |

## D1 Schema

```sql
CREATE TABLE IF NOT EXISTS audit_index (
  record_id TEXT PRIMARY KEY,
  namespace TEXT NOT NULL,
  event_type TEXT NOT NULL,
  hash TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  actor TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  payload_summary TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_audit_namespace ON audit_index(namespace);
CREATE INDEX IF NOT EXISTS idx_audit_event_type ON audit_index(event_type);
CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_index(actor);
CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_index(timestamp);
CREATE INDEX IF NOT EXISTS idx_audit_ns_ts ON audit_index(namespace, timestamp);
```

## Chain Head Management

This library does not manage the chain head for you. You must persist the `newChainHead` returned by `writeRecord()` and pass it back on the next write. Appends for a namespace must be serialized by the caller; two writers that read the same head and append concurrently can create a branch. Good options:

- **Durable Object storage** -- single-writer guarantee, no race conditions (recommended)
- **KV** -- works if writes are serialized
- **D1 row** -- query the latest hash from the index as fallback

Pass the saved head to `verifyChain()` as `expectedChainHead`.

If you lose the chain head, you can keep appending by using the hash of the most recent record in R2. A rebuilt head can't show whether later records were deleted before you rebuilt it, so note when you did.

## Design Principles

- **R2 is truth, D1 is convenience.** If they diverge, R2 wins.
- **Tamper evidence is not retention.** Use an R2 bucket lock when stored records must be protected from overwrite or deletion.
- **Append-only.** There is no update or delete operation.
- **Fail loud.** If the audit write fails, the caller is expected to abort the audited operation.
- **Namespace isolation.** Multiple independent chains can coexist in the same R2 bucket and D1 table. Reading `a` doesn't include `a/b`.
- **Zero dependencies.** Only Web Crypto API and Cloudflare bindings.

## License

Apache-2.0
