/**
 * Tests for core hash chain logic: computeHash, writeRecord, getRecord, getRecords, verifyChain.
 *
 * Mocks R2 and D1 bindings to test in isolation.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { computeHash, writeRecord, getRecord, getRecords, verifyChain } from '../src/chain';
import type { VerificationOptions } from '../src/index';
import { GENESIS_HASH } from '../src/types';
import type { AuditBindings, AuditRecord, R2Bucket, D1Database } from '../src/types';

// ---------------------------------------------------------------------------
// Mock helpers
// ---------------------------------------------------------------------------

/**
 * In-memory R2 mock that stores JSON strings keyed by path.
 *
 * `list()` paginates like the real R2 binding: at most `pageSize` keys per
 * call (R2's own cap is 1000), with `truncated` and `cursor` set when more
 * remain. A mock that returns every key in one page cannot catch unpaginated
 * reads, so the page size is faithful by default and shrinkable for tests.
 */
function createMockR2(
  pageSize = 1000
): R2Bucket & { _store: Map<string, string>; readonly _listCalls: number } {
  const store = new Map<string, string>();
  let listCalls = 0;

  return {
    _store: store,
    get _listCalls() {
      return listCalls;
    },
    async put(key: string, value: string | ArrayBuffer | ReadableStream) {
      store.set(key, typeof value === 'string' ? value : '');
    },
    async get(key: string) {
      const data = store.get(key);
      if (!data) return null;
      return { text: async () => data };
    },
    async list(options: { prefix: string; cursor?: string }) {
      listCalls++;
      const all = [...store.keys()]
        .filter((k) => k.startsWith(options.prefix))
        .sort();

      const start = options.cursor ? Number(options.cursor) : 0;
      const page = all.slice(start, start + pageSize);
      const end = start + page.length;
      const truncated = end < all.length;

      return {
        objects: page.map((key) => ({ key })),
        truncated,
        ...(truncated ? { cursor: String(end) } : {}),
      };
    },
  };
}

/** In-memory D1 mock with just enough fidelity for insertIndex / queryIndex. */
function createMockD1(): D1Database & { _rows: Record<string, unknown>[] } {
  const rows: Record<string, unknown>[] = [];

  const stmt = (query: string) => {
    let boundValues: unknown[] = [];

    const self = {
      bind(...values: unknown[]) {
        boundValues = values;
        return self;
      },
      async run() {
        // INSERT path — store the bound values as a row
        if (query.trim().toUpperCase().startsWith('INSERT')) {
          const cols = [
            'record_id',
            'namespace',
            'event_type',
            'hash',
            'prev_hash',
            'actor',
            'timestamp',
            'payload_summary',
          ];
          const row: Record<string, unknown> = {};
          cols.forEach((c, i) => (row[c] = boundValues[i]));
          row.created_at = new Date().toISOString();
          rows.push(row);
        }
        return {};
      },
      async all<T = unknown>() {
        // SELECT path — very simplified: return all rows (filtering tested in index-store.test.ts)
        return { results: rows as T[] };
      },
    };

    return self;
  };

  return {
    _rows: rows,
    prepare: stmt,
  };
}

function createBindings(pageSize?: number): AuditBindings & {
  _r2: ReturnType<typeof createMockR2>;
  _d1: ReturnType<typeof createMockD1>;
} {
  const r2 = createMockR2(pageSize);
  const d1 = createMockD1();
  return {
    AUDIT_BUCKET: r2,
    AUDIT_DB: d1,
    _r2: r2,
    _d1: d1,
  };
}

// ---------------------------------------------------------------------------
// computeHash
// ---------------------------------------------------------------------------

describe('computeHash', () => {
  it('returns a 64-character hex string', async () => {
    const hash = await computeHash(GENESIS_HASH, new Uint8Array([1, 2, 3]));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is deterministic — same inputs yield same output', async () => {
    const data = new TextEncoder().encode('hello');
    const h1 = await computeHash('abc', data);
    const h2 = await computeHash('abc', data);
    expect(h1).toBe(h2);
  });

  it('changes when prevHash changes', async () => {
    const data = new TextEncoder().encode('hello');
    const h1 = await computeHash('aaa', data);
    const h2 = await computeHash('bbb', data);
    expect(h1).not.toBe(h2);
  });

  it('changes when recordBytes change', async () => {
    const h1 = await computeHash('same', new TextEncoder().encode('alpha'));
    const h2 = await computeHash('same', new TextEncoder().encode('beta'));
    expect(h1).not.toBe(h2);
  });

  it('handles empty recordBytes', async () => {
    const hash = await computeHash(GENESIS_HASH, new Uint8Array([]));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('includes prevHash in the computation (not just recordBytes)', async () => {
    // Hash with genesis should differ from hash with different prevHash even on same data
    const data = new TextEncoder().encode('test');
    const withGenesis = await computeHash(GENESIS_HASH, data);
    const withOther = await computeHash('f'.repeat(64), data);
    expect(withGenesis).not.toBe(withOther);
  });
});

// ---------------------------------------------------------------------------
// writeRecord
// ---------------------------------------------------------------------------

describe('writeRecord', () => {
  let bindings: ReturnType<typeof createBindings>;

  beforeEach(() => {
    bindings = createBindings();
  });

  it('returns a record with a valid hash and record_id', async () => {
    const { record, newChainHead } = await writeRecord(bindings, {
      namespace: 'test-ns',
      chainHead: GENESIS_HASH,
      event_type: 'user.created',
      actor: 'admin',
      payload: { user: 'alice' },
    });

    expect(record.record_id).toBeTruthy();
    expect(record.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(record.namespace).toBe('test-ns');
    expect(record.event_type).toBe('user.created');
    expect(record.actor).toBe('admin');
    expect(record.prev_hash).toBe(GENESIS_HASH);
    expect(record.payload).toEqual({ user: 'alice' });
    expect(newChainHead).toBe(record.hash);
  });

  it('writes the record to R2', async () => {
    const { record } = await writeRecord(bindings, {
      namespace: 'test-ns',
      chainHead: GENESIS_HASH,
      event_type: 'evt',
      actor: 'bot',
      payload: {},
    });

    const key = `audit/test-ns/${record.record_id}.json`;
    expect(bindings._r2._store.has(key)).toBe(true);

    const stored = JSON.parse(bindings._r2._store.get(key)!);
    expect(stored.record_id).toBe(record.record_id);
    expect(stored.hash).toBe(record.hash);
  });

  it('indexes the record in D1', async () => {
    await writeRecord(bindings, {
      namespace: 'test-ns',
      chainHead: GENESIS_HASH,
      event_type: 'evt',
      actor: 'bot',
      payload: { key: 'value' },
    });

    expect(bindings._d1._rows.length).toBe(1);
    expect(bindings._d1._rows[0].namespace).toBe('test-ns');
  });

  it('chains records by linking prevHash to the previous head', async () => {
    const { newChainHead: head1 } = await writeRecord(bindings, {
      namespace: 'ns',
      chainHead: GENESIS_HASH,
      event_type: 'a',
      actor: 'bot',
      payload: {},
    });

    const { record: r2 } = await writeRecord(bindings, {
      namespace: 'ns',
      chainHead: head1,
      event_type: 'b',
      actor: 'bot',
      payload: {},
    });

    expect(r2.prev_hash).toBe(head1);
  });

  it('uses GENESIS_HASH when chainHead is empty string', async () => {
    const { record } = await writeRecord(bindings, {
      namespace: 'ns',
      chainHead: '',
      event_type: 'evt',
      actor: 'bot',
      payload: {},
    });

    expect(record.prev_hash).toBe(GENESIS_HASH);
  });

  it('includes optional metadata when provided', async () => {
    const { record } = await writeRecord(bindings, {
      namespace: 'ns',
      chainHead: GENESIS_HASH,
      event_type: 'evt',
      actor: 'bot',
      payload: {},
      metadata: { correlation_id: 'abc-123' },
    });

    expect(record.metadata).toEqual({ correlation_id: 'abc-123' });
  });

  it('omits metadata key entirely when not provided', async () => {
    const { record } = await writeRecord(bindings, {
      namespace: 'ns',
      chainHead: GENESIS_HASH,
      event_type: 'evt',
      actor: 'bot',
      payload: {},
    });

    expect('metadata' in record).toBe(false);
  });

  it('produces unique record IDs for consecutive writes', async () => {
    const { record: r1 } = await writeRecord(bindings, {
      namespace: 'ns',
      chainHead: GENESIS_HASH,
      event_type: 'evt',
      actor: 'bot',
      payload: {},
    });

    const { record: r2 } = await writeRecord(bindings, {
      namespace: 'ns',
      chainHead: r1.hash,
      event_type: 'evt',
      actor: 'bot',
      payload: {},
    });

    expect(r1.record_id).not.toBe(r2.record_id);
  });
});

// ---------------------------------------------------------------------------
// getRecord
// ---------------------------------------------------------------------------

describe('getRecord', () => {
  let bindings: ReturnType<typeof createBindings>;

  beforeEach(() => {
    bindings = createBindings();
  });

  it('retrieves a previously written record', async () => {
    const { record: written } = await writeRecord(bindings, {
      namespace: 'ns',
      chainHead: GENESIS_HASH,
      event_type: 'evt',
      actor: 'bot',
      payload: { x: 1 },
    });

    const fetched = await getRecord(bindings, 'ns', written.record_id);
    expect(fetched).not.toBeNull();
    expect(fetched!.record_id).toBe(written.record_id);
    expect(fetched!.hash).toBe(written.hash);
    expect(fetched!.payload).toEqual({ x: 1 });
  });

  it('returns null for a non-existent record ID', async () => {
    const result = await getRecord(bindings, 'ns', 'does-not-exist');
    expect(result).toBeNull();
  });

  it('returns null when namespace does not match', async () => {
    const { record } = await writeRecord(bindings, {
      namespace: 'ns-a',
      chainHead: GENESIS_HASH,
      event_type: 'evt',
      actor: 'bot',
      payload: {},
    });

    // Same record ID but wrong namespace
    const result = await getRecord(bindings, 'ns-b', record.record_id);
    expect(result).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// getRecords
// ---------------------------------------------------------------------------

describe('getRecords', () => {
  let bindings: ReturnType<typeof createBindings>;

  beforeEach(() => {
    bindings = createBindings();
  });

  it('returns an empty array for a namespace with no records', async () => {
    const records = await getRecords(bindings, 'empty-ns');
    expect(records).toEqual([]);
  });

  it('returns all records for a namespace sorted by timestamp', async () => {
    const { newChainHead: h1 } = await writeRecord(bindings, {
      namespace: 'ns',
      chainHead: GENESIS_HASH,
      event_type: 'first',
      actor: 'bot',
      payload: {},
    });

    // Small delay to ensure different timestamps
    await new Promise((r) => setTimeout(r, 5));

    await writeRecord(bindings, {
      namespace: 'ns',
      chainHead: h1,
      event_type: 'second',
      actor: 'bot',
      payload: {},
    });

    const records = await getRecords(bindings, 'ns');
    expect(records.length).toBe(2);
    // Sorted ascending by timestamp
    expect(records[0].event_type).toBe('first');
    expect(records[1].event_type).toBe('second');
  });

  it('isolates records by namespace', async () => {
    await writeRecord(bindings, {
      namespace: 'ns-a',
      chainHead: GENESIS_HASH,
      event_type: 'evt',
      actor: 'bot',
      payload: {},
    });

    await writeRecord(bindings, {
      namespace: 'ns-b',
      chainHead: GENESIS_HASH,
      event_type: 'evt',
      actor: 'bot',
      payload: {},
    });

    const nsA = await getRecords(bindings, 'ns-a');
    const nsB = await getRecords(bindings, 'ns-b');

    expect(nsA.length).toBe(1);
    expect(nsB.length).toBe(1);
    expect(nsA[0].namespace).toBe('ns-a');
    expect(nsB[0].namespace).toBe('ns-b');
  });
});

// ---------------------------------------------------------------------------
// verifyChain
// ---------------------------------------------------------------------------

describe('verifyChain', () => {
  let bindings: ReturnType<typeof createBindings>;

  beforeEach(() => {
    bindings = createBindings();
  });

  it('returns valid: true for an empty namespace', async () => {
    const result = await verifyChain(bindings, 'empty');
    expect(result.valid).toBe(true);
    expect(result.record_count).toBe(0);
  });

  it('validates a single-record chain', async () => {
    await writeRecord(bindings, {
      namespace: 'ns',
      chainHead: GENESIS_HASH,
      event_type: 'evt',
      actor: 'bot',
      payload: {},
    });

    const result = await verifyChain(bindings, 'ns');
    expect(result.valid).toBe(true);
    expect(result.record_count).toBe(1);
  });

  it('validates a multi-record chain', async () => {
    const { newChainHead: h1 } = await writeRecord(bindings, {
      namespace: 'ns',
      chainHead: GENESIS_HASH,
      event_type: 'a',
      actor: 'bot',
      payload: { step: 1 },
    });

    // Small delay to ensure distinct timestamps for ordering
    await new Promise((r) => setTimeout(r, 5));

    const { newChainHead: h2 } = await writeRecord(bindings, {
      namespace: 'ns',
      chainHead: h1,
      event_type: 'b',
      actor: 'bot',
      payload: { step: 2 },
    });

    await new Promise((r) => setTimeout(r, 5));

    await writeRecord(bindings, {
      namespace: 'ns',
      chainHead: h2,
      event_type: 'c',
      actor: 'bot',
      payload: { step: 3 },
    });

    const result = await verifyChain(bindings, 'ns');
    expect(result.valid).toBe(true);
    expect(result.record_count).toBe(3);
  });

  it('detects a self-consistent branch with two records sharing a previous hash', async () => {
    const { newChainHead: h1 } = await writeRecord(bindings, {
      namespace: 'ns',
      chainHead: GENESIS_HASH,
      event_type: 'root',
      actor: 'bot',
      payload: {},
    });

    await new Promise((r) => setTimeout(r, 5));

    await writeRecord(bindings, {
      namespace: 'ns',
      chainHead: h1,
      event_type: 'main',
      actor: 'bot',
      payload: {},
    });

    await new Promise((r) => setTimeout(r, 5));

    const { record: branched } = await writeRecord(bindings, {
      namespace: 'ns',
      chainHead: h1,
      event_type: 'branch',
      actor: 'bot',
      payload: {},
    });

    const result = await verifyChain(bindings, 'ns');
    expect(result.valid).toBe(false);
    expect(result.broken_at).toBe(branched.record_id);
    expect(result.error).toContain('Branch detected');
  });

  it('detects a chain that starts without the genesis hash', async () => {
    const { record } = await writeRecord(bindings, {
      namespace: 'ns',
      chainHead: 'f'.repeat(64),
      event_type: 'orphan',
      actor: 'bot',
      payload: {},
    });

    const result = await verifyChain(bindings, 'ns');
    expect(result.valid).toBe(false);
    expect(result.broken_at).toBe(record.record_id);
    expect(result.error).toContain('Missing previous record');
  });

  it('detects multiple genesis records in one namespace', async () => {
    await writeRecord(bindings, {
      namespace: 'ns',
      chainHead: GENESIS_HASH,
      event_type: 'first',
      actor: 'bot',
      payload: {},
    });

    await new Promise((r) => setTimeout(r, 5));

    const { record: secondGenesis } = await writeRecord(bindings, {
      namespace: 'ns',
      chainHead: GENESIS_HASH,
      event_type: 'second',
      actor: 'bot',
      payload: {},
    });

    const result = await verifyChain(bindings, 'ns');
    expect(result.valid).toBe(false);
    expect(result.broken_at).toBe(secondGenesis.record_id);
    expect(result.error).toContain('Multiple genesis records');
  });

  it('detects tail truncation when the expected chain head is supplied', async () => {
    const { newChainHead: h1 } = await writeRecord(bindings, {
      namespace: 'ns',
      chainHead: GENESIS_HASH,
      event_type: 'a',
      actor: 'bot',
      payload: {},
    });

    await new Promise((r) => setTimeout(r, 5));

    const { record: r2, newChainHead: h2 } = await writeRecord(bindings, {
      namespace: 'ns',
      chainHead: h1,
      event_type: 'b',
      actor: 'bot',
      payload: {},
    });

    bindings._r2._store.delete(`audit/ns/${r2.record_id}.json`);

    const opts: VerificationOptions = { expectedChainHead: h2 };
    const result = await verifyChain(bindings, 'ns', opts);
    expect(result.valid).toBe(false);
    expect(result.error).toContain('Chain head mismatch');
  });

  it('detects record count mismatches when an expected count is supplied', async () => {
    await writeRecord(bindings, {
      namespace: 'ns',
      chainHead: GENESIS_HASH,
      event_type: 'a',
      actor: 'bot',
      payload: {},
    });

    const result = await verifyChain(bindings, 'ns', { expectedRecordCount: 2 });
    expect(result.valid).toBe(false);
    expect(result.error).toContain('Record count mismatch');
  });

  it('detects a tampered hash', async () => {
    const { record, newChainHead: h1 } = await writeRecord(bindings, {
      namespace: 'ns',
      chainHead: GENESIS_HASH,
      event_type: 'evt',
      actor: 'bot',
      payload: { original: true },
    });

    // Tamper with the stored record in R2
    const key = `audit/ns/${record.record_id}.json`;
    const tampered = { ...record, hash: 'a'.repeat(64) };
    bindings._r2._store.set(key, JSON.stringify(tampered));

    const result = await verifyChain(bindings, 'ns');
    expect(result.valid).toBe(false);
    expect(result.broken_at).toBe(record.record_id);
    expect(result.error).toContain('Hash mismatch');
  });

  it('detects a tampered payload', async () => {
    const { record } = await writeRecord(bindings, {
      namespace: 'ns',
      chainHead: GENESIS_HASH,
      event_type: 'evt',
      actor: 'bot',
      payload: { amount: 100 },
    });

    // Tamper with payload but keep original hash
    const key = `audit/ns/${record.record_id}.json`;
    const tampered = { ...record, payload: { amount: 999 } };
    bindings._r2._store.set(key, JSON.stringify(tampered));

    const result = await verifyChain(bindings, 'ns');
    expect(result.valid).toBe(false);
    expect(result.broken_at).toBe(record.record_id);
  });

  it('detects a tampered actor', async () => {
    const { record } = await writeRecord(bindings, {
      namespace: 'ns',
      chainHead: GENESIS_HASH,
      event_type: 'evt',
      actor: 'admin',
      payload: {},
    });

    const key = `audit/ns/${record.record_id}.json`;
    const tampered = { ...record, actor: 'impersonator' };
    bindings._r2._store.set(key, JSON.stringify(tampered));

    const result = await verifyChain(bindings, 'ns');
    expect(result.valid).toBe(false);
  });

  it('detects a tampered prev_hash (broken link)', async () => {
    const { newChainHead: h1 } = await writeRecord(bindings, {
      namespace: 'ns',
      chainHead: GENESIS_HASH,
      event_type: 'a',
      actor: 'bot',
      payload: {},
    });

    await new Promise((r) => setTimeout(r, 5));

    const { record: r2 } = await writeRecord(bindings, {
      namespace: 'ns',
      chainHead: h1,
      event_type: 'b',
      actor: 'bot',
      payload: {},
    });

    // Tamper with prev_hash of second record
    const key = `audit/ns/${r2.record_id}.json`;
    const tampered = { ...r2, prev_hash: 'b'.repeat(64) };
    bindings._r2._store.set(key, JSON.stringify(tampered));

    const result = await verifyChain(bindings, 'ns');
    expect(result.valid).toBe(false);
    expect(result.broken_at).toBe(r2.record_id);
  });

  it('validates chain with metadata records', async () => {
    const { newChainHead: h1 } = await writeRecord(bindings, {
      namespace: 'ns',
      chainHead: GENESIS_HASH,
      event_type: 'a',
      actor: 'bot',
      payload: {},
      metadata: { trace: '123' },
    });

    await new Promise((r) => setTimeout(r, 5));

    await writeRecord(bindings, {
      namespace: 'ns',
      chainHead: h1,
      event_type: 'b',
      actor: 'bot',
      payload: {},
    });

    const result = await verifyChain(bindings, 'ns');
    expect(result.valid).toBe(true);
    expect(result.record_count).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// GENESIS_HASH constant
// ---------------------------------------------------------------------------

describe('GENESIS_HASH', () => {
  it('is 64 hex zeros', () => {
    expect(GENESIS_HASH).toBe('0'.repeat(64));
    expect(GENESIS_HASH.length).toBe(64);
  });
});

// ---------------------------------------------------------------------------
// Round-trip integrity
// ---------------------------------------------------------------------------

describe('round-trip integrity', () => {
  it('written record matches fetched record exactly', async () => {
    const bindings = createBindings();

    const { record: written } = await writeRecord(bindings, {
      namespace: 'integrity',
      chainHead: GENESIS_HASH,
      event_type: 'test',
      actor: 'ci',
      payload: { nested: { deep: [1, 2, 3] } },
      metadata: { tags: ['a', 'b'] },
    });

    const fetched = await getRecord(bindings, 'integrity', written.record_id);
    expect(fetched).toEqual(written);
  });

  it('fetched record passes hash verification', async () => {
    const bindings = createBindings();

    const { record } = await writeRecord(bindings, {
      namespace: 'verify',
      chainHead: GENESIS_HASH,
      event_type: 'test',
      actor: 'ci',
      payload: { data: 'value' },
    });

    // Manually recompute the hash and confirm it matches
    const recordData: Record<string, unknown> = {
      record_id: record.record_id,
      namespace: record.namespace,
      event_type: record.event_type,
      prev_hash: record.prev_hash,
      actor: record.actor,
      timestamp: record.timestamp,
      payload: record.payload,
    };
    if (record.metadata) {
      recordData.metadata = record.metadata;
    }

    const encoder = new TextEncoder();
    const recordBytes = encoder.encode(JSON.stringify(recordData));
    const expectedHash = await computeHash(record.prev_hash, recordBytes);

    expect(record.hash).toBe(expectedHash);
  });
});

// ---------------------------------------------------------------------------
// R2 list pagination
// ---------------------------------------------------------------------------

/** Append `count` records to a namespace, threading the chain head. */
async function appendRecords(
  bindings: ReturnType<typeof createBindings>,
  namespace: string,
  count: number
): Promise<string> {
  let chainHead = GENESIS_HASH;
  for (let i = 0; i < count; i++) {
    const { newChainHead } = await writeRecord(bindings, {
      namespace,
      chainHead,
      event_type: 'test.event',
      actor: 'tester',
      payload: { i },
    });
    chainHead = newChainHead;
  }
  return chainHead;
}

describe('nested namespaces', () => {
  it('keeps a namespace separate from those nested under it', async () => {
    const bindings = createBindings(2); // small pages, so some hold only nested records
    const head = await appendRecords(bindings, 'a', 3);
    const nestedHead = await appendRecords(bindings, 'a/b', 5);

    const records = await getRecords(bindings, 'a');
    expect(records).toHaveLength(3);
    expect(records.every((record) => record.namespace === 'a')).toBe(true);
    expect(await verifyChain(bindings, 'a', { expectedChainHead: head })).toMatchObject({ valid: true, record_count: 3 });
    expect(await verifyChain(bindings, 'a/b', { expectedChainHead: nestedHead })).toMatchObject({ valid: true, record_count: 5 });
  });

  it.each([
    ['NFD', 'NFC'],
    ['NFC', 'NFD'],
  ])('finds an accented namespace written as %s and read as %s', async (written, read) => {
    const bindings = createBindings();
    const head = await appendRecords(bindings, 'ééé'.normalize(written), 3);
    await appendRecords(bindings, 'ééé/b'.normalize(written), 2);

    // Like R2: match on normalized keys, but list the encoding they were stored with.
    bindings._r2.list = async ({ prefix }) => ({
      objects: [...bindings._r2._store.keys()]
        .filter((key) => key.normalize('NFC').startsWith(prefix.normalize('NFC')))
        .map((key) => ({ key })),
      truncated: false,
    });

    const result = await verifyChain(bindings, 'ééé'.normalize(read), { expectedChainHead: head });
    expect(result).toMatchObject({ valid: true, record_count: 3 });
  });

  it('throws if R2 lists a key outside the namespace', async () => {
    const bindings = createBindings();
    await appendRecords(bindings, 'other', 1);
    const { list } = bindings._r2;
    bindings._r2.list = () => list({ prefix: 'audit/other/' });

    await expect(getRecords(bindings, 'a')).rejects.toThrow('returned unrelated key');
  });

  it('does not read a nested record through its parent namespace', async () => {
    const bindings = createBindings();
    await appendRecords(bindings, 'a/b', 1);
    const [record] = await getRecords(bindings, 'a/b');

    expect(await getRecord(bindings, 'a', `b/${record.record_id}`)).toBeNull();
    expect(await getRecord(bindings, 'a/b', record.record_id)).toEqual(record);
  });
});

describe('R2 list pagination', () => {
  it('getRecords returns every record across multiple pages', async () => {
    const bindings = createBindings(3);
    await appendRecords(bindings, 'paged', 7);

    const records = await getRecords(bindings, 'paged');

    expect(records).toHaveLength(7);
    expect(bindings._r2._listCalls).toBe(3);
  });

  it('verifyChain stays valid across a pagination boundary', async () => {
    const bindings = createBindings(3);
    const chainHead = await appendRecords(bindings, 'paged', 7);

    const result = await verifyChain(bindings, 'paged', {
      expectedChainHead: chainHead,
      expectedRecordCount: 7,
    });

    expect(result.valid).toBe(true);
    expect(result.record_count).toBe(7);
  });

  it.each([undefined, ''])('throws when a truncated page has cursor %j', async (cursor) => {
    const bindings = createBindings(3);
    await appendRecords(bindings, 'paged', 7);
    const list = bindings._r2.list;
    bindings._r2.list = async (options) => ({ ...(await list(options)), cursor });

    await expect(getRecords(bindings, 'paged')).rejects.toThrow('returned no cursor');
    await expect(verifyChain(bindings, 'paged')).rejects.toThrow('returned no cursor');
  });

  it('throws on a later page before fetching its records', async () => {
    const bindings = createBindings(3);
    await appendRecords(bindings, 'paged', 7);
    const { list, get } = bindings._r2;
    let gets = 0;
    bindings._r2.get = async (key) => {
      gets++;
      return get(key);
    };
    bindings._r2.list = async (options) => {
      const page = await list(options);
      return options.cursor ? { ...page, cursor: undefined } : page;
    };

    await expect(getRecords(bindings, 'paged')).rejects.toThrow('returned no cursor');
    expect(gets).toBe(3);
  });

  it.each([[['3']], [['3', '6']]])('throws when cursors %j repeat', async (cursors) => {
    const bindings = createBindings(3);
    await appendRecords(bindings, 'paged', 7);
    const { list } = bindings._r2;
    let lists = 0;
    bindings._r2.list = async (options) => {
      if (lists > 5) throw new Error('still looping');
      const cursor = cursors[lists++ % cursors.length];
      return { ...(await list(options)), truncated: true, cursor };
    };

    await expect(getRecords(bindings, 'paged')).rejects.toThrow('same cursor twice');
  });

  it.each(['{"record_id":', 'null', '5', '[]', '{}'])('names the record when its body is %s', async (body) => {
    const bindings = createBindings();
    await appendRecords(bindings, 'corrupt', 3);
    const key = [...bindings._r2._store.keys()][1];
    const recordId = key.split('/')[2].replace('.json', '');
    bindings._r2._store.set(key, body);

    const message = `"${key}" is not a valid audit record`;
    await expect(verifyChain(bindings, 'corrupt')).rejects.toThrow(message);
    await expect(getRecord(bindings, 'corrupt', recordId)).rejects.toThrow(message);
  });

  it.each([
    ['approved_by', 'mallory'],
    ['__proto__', { admin: true }],
    ['metadata', null],
    ['metadata', false],
  ])('rejects a record with an added %s field (%j)', async (field, value) => {
    const bindings = createBindings();
    const chainHead = await appendRecords(bindings, 'forged', 2);
    const [{ record_id }] = await getRecords(bindings, 'forged');
    const key = `audit/forged/${record_id}.json`;
    const added = `,${JSON.stringify(field)}:${JSON.stringify(value)}}`;
    bindings._r2._store.set(key, bindings._r2._store.get(key)!.replace(/}$/, added));

    const message = `"${key}" is not a valid audit record: unexpected field "${field}"`;
    await expect(getRecord(bindings, 'forged', record_id)).rejects.toThrow(message);
    await expect(getRecords(bindings, 'forged')).rejects.toThrow(message);
    await expect(verifyChain(bindings, 'forged', { expectedChainHead: chainHead })).rejects.toThrow(message);
  });

  it.each([
    ['null to 1e999', '"limit":null', '"limit":1e999'],
    ['0 to -0', '"used":0', '"used":-0'],
    ['a duplicate field', '"payload":', '"payload":{"limit":5},"payload":'],
    ['whitespace', '"payload":', '"payload": '],
  ])('rejects altered text that hashes the same: %s', async (_name, from, to) => {
    const bindings = createBindings();
    const { record, newChainHead } = await writeRecord(bindings, {
      namespace: 'altered',
      chainHead: GENESIS_HASH,
      event_type: 'e',
      actor: 'a',
      payload: { limit: null, used: 0 },
    });
    const key = `audit/altered/${record.record_id}.json`;
    const text = bindings._r2._store.get(key)!;
    expect(text).toContain(from);
    bindings._r2._store.set(key, text.replace(from, to));

    const message = `"${key}" is not a valid audit record: its text isn't in the form writeRecord stores`;
    await expect(getRecord(bindings, 'altered', record.record_id)).rejects.toThrow(message);
    await expect(verifyChain(bindings, 'altered', { expectedChainHead: newChainHead })).rejects.toThrow(message);
  });

  it('accepts its own records with unusual payload values', async () => {
    const bindings = createBindings();
    const unusual = {
      10: 'a', 9: 'b', z: 1, a: 2, '': 'empty key', ['__proto__']: 'own key',
      numbers: [-0, 0.1 + 0.2, 1e21, 1e-7, 5e-324, Number.MAX_VALUE, NaN, Infinity],
      text: 'é e\u0301 😀 \ud83d \u2028 \u0000 "quoted" \\ </script>',
      date: new Date(0), missing: undefined, list: [undefined, null], nested: { 2: {}, 1: [] },
    };
    const { record, newChainHead } = await writeRecord(bindings, {
      namespace: 'own', chainHead: GENESIS_HASH, event_type: 'e', actor: 'a', payload: unusual, metadata: unusual,
    });

    expect(await getRecord(bindings, 'own', record.record_id)).not.toBeNull();
    expect((await verifyChain(bindings, 'own', { expectedChainHead: newChainHead })).valid).toBe(true);
  });

  it('refuses to write to a namespace R2 cannot store exactly', async () => {
    const bindings = createBindings();
    await expect(appendRecords(bindings, '😀'.slice(0, 1), 1)).rejects.toThrow('unpaired surrogate');
    expect(bindings._r2._store.size).toBe(0);
    expect(bindings._d1._rows).toHaveLength(0);
    await appendRecords(bindings, '😀', 1);
    expect(await getRecords(bindings, '😀')).toHaveLength(1);
  });

  it.each(['audit/other/ID.json', 'audit/moved/renamed.json'])('rejects a record moved to %s', async (target) => {
    const bindings = createBindings();
    const chainHead = await appendRecords(bindings, 'moved', 1);
    const [ownKey] = bindings._r2._store.keys();
    const key = target.replace('ID', ownKey.split('/')[2].replace('.json', ''));
    bindings._r2._store.set(key, bindings._r2._store.get(ownKey)!);
    bindings._r2._store.delete(ownKey);
    const [, namespace, file] = key.split('/');

    const message = `"${key}" is not a valid audit record: it belongs at "${ownKey}"`;
    await expect(getRecord(bindings, namespace, file.replace('.json', ''))).rejects.toThrow(message);
    await expect(getRecords(bindings, namespace)).rejects.toThrow(message);
    await expect(verifyChain(bindings, namespace, { expectedChainHead: chainHead })).rejects.toThrow(message);
  });

  it('accepts records with metadata and accented namespaces', async () => {
    const bindings = createBindings();
    const { record, newChainHead } = await writeRecord(bindings, {
      namespace: 'café'.normalize('NFC'),
      chainHead: GENESIS_HASH,
      event_type: 'e',
      actor: 'a',
      payload: {},
      metadata: { ip: '203.0.113.1' },
    });
    // R2 finds the same object through either encoding.
    const { get } = bindings._r2;
    bindings._r2.get = (key) => get(key.normalize('NFC'));

    expect(await getRecord(bindings, 'café'.normalize('NFD'), record.record_id)).toEqual(record);
    const result = await verifyChain(bindings, 'café'.normalize('NFC'), { expectedChainHead: newChainHead });
    expect(result.valid).toBe(true);
  });

  it('needs the saved head to catch a replaced last record', async () => {
    const bindings = createBindings();
    const secondHead = await appendRecords(bindings, 'swap', 2);
    const append = (payload: Record<string, unknown>) =>
      writeRecord(bindings, { namespace: 'swap', chainHead: secondHead, event_type: 'e', actor: 'a', payload });
    const { record, newChainHead: savedHead } = await append({ original: true });
    bindings._r2._store.delete(`audit/swap/${record.record_id}.json`);
    const { newChainHead: replacedHead } = await append({ original: false });

    const valid = async (opts: Parameters<typeof verifyChain>[2]) =>
      (await verifyChain(bindings, 'swap', opts)).valid;
    expect(await valid({ expectedChainHead: savedHead })).toBe(false);
    expect(await valid({ expectedRecordCount: 3 })).toBe(true);
    expect(await valid({ expectedChainHead: replacedHead })).toBe(true);
  });

  it('catches a deleted last record on retry only when given an anchor', async () => {
    const bindings = createBindings();
    const chainHead = await appendRecords(bindings, 'gone', 3);
    const last = (await getRecords(bindings, 'gone')).find((record) => record.hash === chainHead)!;
    const { list } = bindings._r2;
    let deleted = false;
    bindings._r2.list = async (options) => {
      const page = await list(options);
      if (!deleted) bindings._r2._store.delete(`audit/gone/${last.record_id}.json`);
      deleted = true;
      return page;
    };

    await expect(verifyChain(bindings, 'gone')).rejects.toThrow('could not be read');
    expect((await verifyChain(bindings, 'gone')).valid).toBe(true);
    expect((await verifyChain(bindings, 'gone', { expectedChainHead: chainHead })).valid).toBe(false);
    expect((await verifyChain(bindings, 'gone', { expectedRecordCount: 3 })).valid).toBe(false);
  });

  it('throws when a listed record cannot be read', async () => {
    const bindings = createBindings();
    const chainHead = await appendRecords(bindings, 'gone', 3);
    const last = (await getRecords(bindings, 'gone')).find((record) => record.hash === chainHead)!;
    const { get } = bindings._r2;
    bindings._r2.get = async (key) => (key.includes(last.record_id) ? null : get(key));

    await expect(getRecords(bindings, 'gone')).rejects.toThrow('could not be read');
    await expect(verifyChain(bindings, 'gone')).rejects.toThrow('could not be read');
  });

  it('does not truncate a chain at the R2 1000-key list cap', async () => {
    // Regression: a single unpaginated list() returned only the first 1000
    // keys, so the 1001st record vanished and verification ran against a
    // partial chain -- reporting either a bogus break or a false-clean pass.
    const bindings = createBindings();
    const chainHead = await appendRecords(bindings, 'big', 1001);

    const records = await getRecords(bindings, 'big');
    expect(records).toHaveLength(1001);

    const result = await verifyChain(bindings, 'big', {
      expectedChainHead: chainHead,
      expectedRecordCount: 1001,
    });

    expect(result.valid).toBe(true);
    expect(result.record_count).toBe(1001);
  });
});
