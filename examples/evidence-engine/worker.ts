/**
 * Evidence Engine — end-to-end example Worker.
 *
 * Validates content against Google E-E-A-T policy and writes a
 * tamper-evident audit record for every validation run.
 *
 * POST /validate   { contentId, content, policyVersion? }
 * GET  /chain/:ns  Retrieve full audit chain for a namespace
 * GET  /verify/:ns Verify chain integrity for a namespace
 *
 * These routes have no authentication. Add your own before deploying.
 */

import { DurableObject } from 'cloudflare:workers';
import { validateEvidence, EVIDENCE_POLICY_PRESETS } from '@stackbilt/evidence-core';
import { toAuditPayload } from '@stackbilt/evidence-core/audit';
import type { EvidenceAuditRecord } from '@stackbilt/evidence-core/audit';
import { writeRecord, getRecords, verifyChain, GENESIS_HASH } from '@stackbilt/audit-chain';
import type { AuditBindings } from '@stackbilt/audit-chain';

interface Env extends AuditBindings {
  AUDIT_CHAIN: DurableObjectNamespace<AuditChain>;
}

/** Allowed in content IDs and namespaces. No "/", and short enough for an R2 key. */
const ID_PATTERN = /^[\w.:-]{1,500}$/;

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Decode a namespace from the URL, or return null if it isn't a valid one. */
function parseNamespace(encoded: string): string | null {
  try {
    const namespace = decodeURIComponent(encoded);
    return ID_PATTERN.test(namespace) ? namespace : null;
  } catch {
    return null;
  }
}

/**
 * One instance per namespace. It saves the chain head outside R2, so deleted
 * records are noticed, and runs one operation at a time, so appends can't branch.
 */
export class AuditChain extends DurableObject<Env> {
  private last: Promise<unknown> = Promise.resolve();

  private inTurn<T>(run: () => Promise<T>): Promise<T> {
    const result = this.last.then(run);
    this.last = result.catch(() => {});
    return result;
  }

  private savedHead() {
    return this.ctx.storage.get<string>('head');
  }

  append(event: EvidenceAuditRecord) {
    return this.inTurn(async () => {
      const savedHead = await this.savedHead();
      const chainHead = savedHead ?? GENESIS_HASH;

      // With no saved head, or after an append that didn't finish, R2 may hold
      // records this object doesn't know about. Continue only if it doesn't.
      if (!savedHead || (await this.ctx.storage.get('appending'))) {
        const { valid, error } = await verifyChain(this.env, event.namespace, {
          expectedChainHead: chainHead,
        });
        if (!valid) throw new Error(`R2 doesn't match the saved chain head: ${error}`);
      }

      await this.ctx.storage.put('appending', true);
      const { record, newChainHead } = await writeRecord(this.env, { ...event, chainHead });
      await this.ctx.storage.put({ head: newChainHead, appending: false });
      return {
        record_id: record.record_id,
        namespace: record.namespace,
        event_type: record.event_type,
        hash: newChainHead,
        timestamp: record.timestamp,
      };
    });
  }

  verify(namespace: string) {
    return this.inTurn(async () =>
      verifyChain(this.env, namespace, {
        expectedChainHead: (await this.savedHead()) ?? GENESIS_HASH,
      }),
    );
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const chainFor = (namespace: string) =>
      env.AUDIT_CHAIN.get(env.AUDIT_CHAIN.idFromName(namespace));

    // POST /validate
    if (req.method === 'POST' && url.pathname === '/validate') {
      let body: { contentId?: unknown; content?: unknown; policyVersion?: unknown } | null;
      try {
        body = await req.json();
      } catch {
        return Response.json({ error: 'Invalid JSON' }, { status: 400 });
      }

      const { contentId, content } = body ?? {};
      const policyVersion = body?.policyVersion ?? 'google_march_2024_core';
      if (typeof contentId !== 'string' || !contentId || typeof content !== 'string' || !content) {
        return Response.json({ error: 'contentId and content are required' }, { status: 400 });
      }
      const namespace = `content:${contentId}`;
      if (!ID_PATTERN.test(namespace)) {
        return Response.json({ error: 'Invalid contentId' }, { status: 400 });
      }
      if (typeof policyVersion !== 'string' || !Object.hasOwn(EVIDENCE_POLICY_PRESETS, policyVersion)) {
        return Response.json({ error: 'Unknown policyVersion' }, { status: 400 });
      }

      // 1. Validate content quality
      const result = await validateEvidence({ content }, { policyVersion });

      // 2. Build audit record (shape-compatible with writeRecord)
      const record = toAuditPayload(result, {
        contentId,
        namespace,
        contentHash: await sha256(content),
      });

      // 3. Append it. Without an audit record, no result is returned.
      let audit;
      try {
        audit = await chainFor(namespace).append(record);
      } catch (error) {
        console.error('Audit record could not be written', error);
        return Response.json({ error: 'Audit record could not be written' }, { status: 500 });
      }

      return Response.json({
        validation: {
          hasGaps: result.hasGaps,
          gapCount: result.gapCount,
          policyVersion: result.policyVersion,
          suggestions: result.suggestions,
        },
        audit,
      });
    }

    // GET /chain/:namespace
    const chainMatch = url.pathname.match(/^\/chain\/(.+)$/);
    if (req.method === 'GET' && chainMatch) {
      const namespace = parseNamespace(chainMatch[1]);
      if (!namespace) return Response.json({ error: 'Invalid namespace' }, { status: 400 });
      try {
        const records = await getRecords(env, namespace);
        return Response.json({ namespace, record_count: records.length, records });
      } catch (error) {
        console.error('Chain could not be read', error);
        return Response.json({ namespace, error: 'Chain could not be read' }, { status: 500 });
      }
    }

    // GET /verify/:namespace
    const verifyMatch = url.pathname.match(/^\/verify\/(.+)$/);
    if (req.method === 'GET' && verifyMatch) {
      const namespace = parseNamespace(verifyMatch[1]);
      if (!namespace) return Response.json({ error: 'Invalid namespace' }, { status: 400 });
      try {
        const result = await chainFor(namespace).verify(namespace);
        return Response.json({ namespace, ...result }, { status: result.valid ? 200 : 409 });
      } catch (error) {
        // The chain couldn't be read in full, so it is unverified, not valid.
        console.error('Chain could not be verified', error);
        return Response.json({ namespace, error: 'Chain could not be verified' }, { status: 500 });
      }
    }

    return Response.json({ error: 'Not found' }, { status: 404 });
  },
};
