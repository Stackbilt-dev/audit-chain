# Changelog

All notable changes to `@stackbilt/audit-chain` will be documented here.

## [Unreleased]

## [0.1.4] — 2026-12-22

### Fixed
- `getRecords` and `verifyChain` read every page of a namespace. Past 1000 records they saw only the first page, so `verifyChain` reported a break in an intact chain (#4)
- `getRecords` and `verifyChain` throw if R2 reports more records but returns no cursor, instead of using a partial read (#8)
- `getRecords` and `verifyChain` throw if a listed record can't be read. It used to be skipped, so a chain missing its last record could verify as valid (#9)
- `getRecords` and `verifyChain` throw if R2 repeats a cursor, instead of looping forever (#9)
- `getRecord`, `getRecords` and `verifyChain` throw an error naming the R2 key when an object isn't a valid audit record (#9)
- Reading a namespace no longer includes namespaces nested under it. `getRecords('a')` also returned the records of `a/b`, and `verifyChain('a')` reported an intact chain as broken (#13)
- `getRecord`, `getRecords` and `verifyChain` throw if a record has a field `writeRecord` doesn't store, or is stored under the wrong key. The hash covers neither, so both used to pass as valid (#14)
- `getRecord`, `getRecords` and `verifyChain` throw if a record's JSON text changes when it is parsed and written again. Changing a stored `null` to `1e999` used to verify as valid and read back as `Infinity` (#15)
- README and the `evidence-engine` example: the audit snippets imported a `getChainHead` that doesn't exist and didn't await `validateEvidence`. The example now saves the chain head outside R2 (#12)

### Changed
- `writeRecord` rejects a namespace containing an unpaired surrogate, such as half an emoji. R2 can't store it exactly, and an existing chain with such a name no longer verifies (#15)
- Records whose stored JSON was reformatted by another tool, for example with added whitespace, are rejected (#15)
- `verifyChain` rejects in some cases where it used to return a result: a listed record that can't be read, or one with missing or added fields or the wrong key. Callers that check only `result.valid` should also handle the rejection (#9, #14)
- The README recommends a saved `expectedChainHead` on every `verifyChain` call, and explains why a count or a head read back from R2 is weaker (#9)

## [0.1.3] — 2026-08-23

### Added
- Evaluation receipt integration example for `@stackbilt/evals`

### Changed
- Clarified that hash chaining provides tamper evidence while R2 bucket locks provide retention enforcement
- Emitted ESM now uses explicit `.js` specifiers so the published package loads in standard Node ESM as well as Worker bundlers

## [0.1.0] — 2026-05-05

### Added
- SHA-256 hash chain core (`writeRecord`, `getRecord`, `getRecords`, `verifyChain`)
- R2 as immutable source of truth with D1 as searchable index
- `computeHash` using Web Crypto API — zero production dependencies
- `queryIndex` for filtered D1 queries (namespace, event_type, actor, time range)
- `GENESIS_HASH` sentinel for chain initialization
- Full TypeScript types: `AuditRecord`, `AuditBindings`, `ChainHead`, `VerificationResult`, `QueryOptions`, `AuditIndexRow`
- `examples/evidence-engine/` — Cloudflare Worker demonstrating integration with `@stackbilt/evidence-core`
