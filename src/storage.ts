/**
 * R2 storage adapter.
 *
 * R2 is the durable source of truth for audit records. Storage-level retention
 * requires a bucket lock configured by the consumer.
 * Path format: audit/{namespace}/{recordId}.json
 */

import type { AuditRecord, R2Bucket } from './types.js';

/**
 * Build the R2 key for a record.
 */
function r2Key(namespace: string, recordId: string): string {
  return `audit/${namespace}/${recordId}.json`;
}

/**
 * Write an audit record to R2.
 *
 * Sets content-type and custom metadata for operational visibility.
 */
export async function writeToR2(
  bucket: R2Bucket,
  namespace: string,
  record: AuditRecord
): Promise<void> {
  const key = r2Key(namespace, record.record_id);
  await bucket.put(key, JSON.stringify(record), {
    httpMetadata: { contentType: 'application/json' },
    customMetadata: {
      namespace,
      event_type: record.event_type,
      hash: record.hash,
    },
  });
}

/**
 * Read a single record from R2 by namespace + record ID.
 */
export async function readFromR2(
  bucket: R2Bucket,
  namespace: string,
  recordId: string
): Promise<AuditRecord | null> {
  // Such an ID would reach into a nested namespace: "a" + "b/id" is "a/b" + "id".
  if (recordId.includes('/')) return null;

  const key = r2Key(namespace, recordId);
  const obj = await bucket.get(key);
  if (!obj) return null;
  return parseRecord(key, await obj.text());
}

/** Every field `writeRecord` stores. All but `hash` are covered by the hash. */
const RECORD_FIELDS = new Set([
  'record_id',
  'namespace',
  'event_type',
  'prev_hash',
  'actor',
  'timestamp',
  'payload',
  'metadata',
  'hash',
]);

/**
 * Parse a stored record, naming its key on failure: it may have been tampered with.
 *
 * Rejects what the hash can't show: text that doesn't survive a JSON round trip,
 * fields the hash doesn't cover, and a record stored under a key other than its own.
 */
function parseRecord(key: string, text: string): AuditRecord {
  let value: Partial<AuditRecord> | null;
  try {
    value = JSON.parse(text);
  } catch (cause) {
    throw new Error(`R2 object "${key}" is not a valid audit record`, { cause });
  }
  const required = [value?.record_id, value?.namespace, value?.timestamp, value?.hash, value?.prev_hash];
  if (!required.every((field) => typeof field === 'string')) {
    throw new Error(`R2 object "${key}" is not a valid audit record`);
  }

  // The hash is checked on parsed values, and different text can parse to the same
  // ones: 1e999 becomes Infinity, which is hashed as null.
  if (JSON.stringify(value) !== text) {
    throw new Error(`R2 object "${key}" is not a valid audit record: its text isn't in the form writeRecord stores`);
  }

  const record = value as AuditRecord;
  // writeRecord leaves out empty metadata, and the hash ignores it.
  const unexpected = Object.keys(record).find(
    (field) => !RECORD_FIELDS.has(field) || (field === 'metadata' && !record.metadata)
  );
  if (unexpected !== undefined) {
    throw new Error(`R2 object "${key}" is not a valid audit record: unexpected field "${unexpected}"`);
  }

  // R2 treats equivalent Unicode keys as the same object.
  const ownKey = r2Key(record.namespace, record.record_id);
  if (ownKey.normalize('NFC') !== key.normalize('NFC')) {
    throw new Error(`R2 object "${key}" is not a valid audit record: it belongs at "${ownKey}"`);
  }
  return record;
}

/**
 * List all records in a namespace from R2, sorted by timestamp ascending.
 *
 * R2 `list()` returns at most 1000 keys per call and signals more with
 * `truncated`/`cursor`. This walks every page: a single unpaginated call
 * silently drops each record past the first page, leaving `verifyChain()`
 * to run against a partial chain.
 *
 * @throws if a listed record is missing or not a valid audit record, or if paging can't continue.
 */
export async function listByNamespace(
  bucket: R2Bucket,
  namespace: string
): Promise<AuditRecord[]> {
  const prefix = `audit/${namespace}/`;
  const wanted = namespace.normalize('NFC');

  const records: AuditRecord[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  do {
    const listed = await bucket.list(cursor ? { prefix, cursor } : { prefix });

    // Without a cursor the remaining records are unreachable. Stopping here
    // would return a partial read that looks complete.
    if (listed.truncated && !listed.cursor) {
      throw new Error(`R2 list() for "${prefix}" was truncated but returned no cursor`);
    }
    cursor = listed.truncated ? listed.cursor : undefined;
    if (cursor) {
      if (seenCursors.has(cursor)) {
        throw new Error(`R2 list() for "${prefix}" returned the same cursor twice`);
      }
      seenCursors.add(cursor);
    }

    for (const object of listed.objects) {
      // The prefix for "a" also matches keys in namespace "a/b". R2 treats
      // equivalent Unicode keys as the same object but lists the encoding it
      // was given, so compare normalized names.
      const found = object.key.slice('audit/'.length, object.key.lastIndexOf('/')).normalize('NFC');
      if (found.startsWith(`${wanted}/`)) continue;
      if (found !== wanted) {
        throw new Error(`R2 list() for "${prefix}" returned unrelated key "${object.key}"`);
      }

      const obj = await bucket.get(object.key);
      if (!obj) {
        throw new Error(`R2 listed "${object.key}" but it could not be read`);
      }
      records.push(parseRecord(object.key, await obj.text()));
    }
  } while (cursor);

  records.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  return records;
}
