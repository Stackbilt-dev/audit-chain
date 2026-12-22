# Example: Evidence Engine Worker

Demonstrates wiring `@stackbilt/evidence-core` and `@stackbilt/audit-chain` together in a Cloudflare Worker. Every content validation run produces a tamper-evident chain entry — creating a provable record of how content earned (or failed to earn) publish approval.

## What it does

| Endpoint | Description |
|---|---|
| `POST /validate` | Validate content quality; write audit record |
| `GET /chain/:namespace` | Retrieve full audit chain for a namespace |
| `GET /verify/:namespace` | Verify the chain against its saved head: 200 valid, 409 broken, 500 could not be read |

The routes have no authentication. Add your own before deploying.

## Integration pattern

`evidence-core` and `audit-chain` have no dependency on each other. The adapter in `@stackbilt/evidence-core/audit` produces an `EvidenceAuditRecord` that is shape-compatible with `writeRecord()`:

```ts
const result = await validateEvidence({ content }, { policyVersion });
const record = toAuditPayload(result, { contentId, namespace });
const audit = await env.AUDIT_CHAIN.get(env.AUDIT_CHAIN.idFromName(namespace)).append(record);
```

## Where the chain head lives

Each namespace has its own `AuditChain` Durable Object, which:

- **saves the chain head outside R2.** `/verify` compares R2 with that saved head, so it notices last records that were deleted or replaced. A head read back from R2 can't show that.
- **runs one operation at a time.** Two requests for the same content can't append to the same head and branch the chain.

If an append fails partway, R2 can hold a record that the saved head doesn't include. The request fails, and `/verify` reports the namespace as broken until someone looks into it. The same happens to a namespace written before this object existed, because it has no saved head.

## Cloudflare bindings

Add to your `wrangler.toml`:

```toml
[[r2_buckets]]
binding = "AUDIT_BUCKET"
bucket_name = "your-audit-bucket"

[[d1_databases]]
binding = "AUDIT_DB"
database_name = "your-audit-db"
database_id = "your-database-id"

[[durable_objects.bindings]]
name = "AUDIT_CHAIN"
class_name = "AuditChain"

[[migrations]]
tag = "v1"
new_sqlite_classes = ["AuditChain"]
```

Run the D1 schema migration before first use:

```bash
npx wrangler d1 execute your-audit-db --remote --file=../../schema.sql
```

## Namespace conventions

| Pattern | Use case |
|---|---|
| `content:{contentId}` | Single-tenant |
| `site:{siteId}:content:{contentId}` | Multi-site |
| `tenant:{tenantId}:content:{contentId}` | Multi-tenant SaaS |

## Canonical event types

This example emits `evidence.validation.completed`. `evidence-core` can build both of these:

| Event type | Emitted by |
|---|---|
| `evidence.validation.completed` | `toAuditPayload()` |
| `evidence.assets.merged` | `toAssetsAuditPayload()` |

Consumer workflows emit the remaining events (`evidence.validation.started`, `evidence.gaps.detected`, `evidence.redraft.completed`, `evidence.approval.granted`, `evidence.publish.allowed`, `evidence.publish.blocked`) at appropriate points in their pipeline.

## Install

```bash
npm install @stackbilt/audit-chain @stackbilt/evidence-core
```
