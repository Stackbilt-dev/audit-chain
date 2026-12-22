# Sealed edge loop Worker

An AI task endpoint that returns output only after it has been checked and the
result has been written to an audit chain. It composes:

| Step | Package |
|---|---|
| Logs and traces, redacted by field name | `@stackbilt/worker-observability` |
| Request schema and authority | `@stackbilt/contracts` |
| Context modules and token budget | `@stackbilt/adf` |
| Evidence gaps, with one redraft | `@stackbilt/evidence-core` |
| Output checks and gate receipt | `@stackbilt/evals` |
| Hash-chained record of the run | `@stackbilt/audit-chain` |

## Endpoints

| Endpoint | Result |
|---|---|
| `POST /tasks` | `200` with the output, `422` if the gate blocks it, `401`/`400` for a bad caller or body, `500` if anything fails, including an audit write |
| `GET /verify/:run_id?head=…&count=…` | `200` if the chain is intact, `409` if not, `401` for a bad caller |

`/tasks` returns the text with its author, date and AI disclosure, plus `run_id`, `chain_head` and `record_count`. Store them outside the
Worker: without them, `/verify` cannot detect records missing from the end.

## Design decisions

- **One namespace per run.** Two requests never extend the same chain head, so
  concurrent requests and retries cannot branch a chain. Do not keep a chain head in
  KV: it has no compare-and-swap. For one long chain, append through a Durable Object
  that holds a lock across the R2 and D1 writes. Separate chains do not reveal that a
  whole run was deleted.
- **Audit writes are awaited.** `ctx.waitUntil()` would send the response before the
  write could fail. It is used only to flush traces.
- **Responses are buffered.** Streamed tokens cannot be taken back when the gate
  blocks or an audit write fails.
- **Blocked runs are recorded too,** ending in `evidence.publish.blocked`.
- **The gate is measured.** Its decision comes from `runEval()` on the final text.
- **The evidence policy asks only for what an AI writer can honestly supply.** The
  Google presets also want first-hand experience and case studies, which a redraft
  loop would push a model to invent.
- **Sources come from the library.** The text needs at least one library link, and
  every other link must be in the library too. A problem triggers the one redraft. This
  does not show that a source supports the claim, and it cannot catch an invented source
  named only in prose beside a valid link.
- **Error text is not logged.** `Redactor` masks by field name, so a secret inside an
  error message would get through. Failures log the stage, error type and trace ID.

## What the audit trail does and doesn't prove

`evidence.publish.allowed` records the gate's decision, not delivery. Each record goes
to R2 and then D1, and the two are not atomic. If a write fails partway, the caller gets
a `500` and no output, but records already in R2 stay there. If only the last D1 write
fails, R2 holds a complete chain ending in `evidence.publish.allowed`.

`contentHash` and `artifact_digest` are the plain SHA-256 of the returned `output.text`.

## Use it

Supply your own `authenticate`, `generate` and `library`:

```ts
import { createWorker } from './worker';

export default createWorker({ authenticate, generate, library });
```

The default export rejects every task until you do. Then:

1. Set the bucket and database in `wrangler.toml`. Keep `nodejs_compat`:
   `@stackbilt/evals` imports Node modules.
2. Apply the index schema:
   `npx wrangler d1 execute your-audit-db --remote --file=../../schema.sql`
3. Add an R2 bucket lock on the `audit/` prefix. Hash chaining detects tampering; the
   lock prevents it.

Run the checks with `npm ci`, `npm run typecheck` and `npm test`.
`@stackbilt/worker-observability` is not on npm, so it installs from a pinned commit.
