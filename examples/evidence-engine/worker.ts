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

  private async head(): Promise<string> {
    return (await this.ctx.storage.get<string>('head')) ?? GENESIS_HASH;
  }

  append(event: EvidenceAuditRecord) {
    return this.inTurn(async () => {
      const { record, newChainHead } = await writeRecord(this.env, {
        ...event,
        chainHead: await this.head(),
      });
      await this.ctx.storage.put('head', newChainHead);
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
      verifyChain(this.env, namespace, { expectedChainHead: await this.head() }),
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

      const { contentId, content, policyVersion = 'google_march_2024_core' } = body ?? {};
      if (typeof contentId !== 'string' || !contentId || typeof content !== 'string' || !content) {
        return Response.json({ error: 'contentId and content are required' }, { status: 400 });
      }
      if (typeof policyVersion !== 'string' || !Object.hasOwn(EVIDENCE_POLICY_PRESETS, policyVersion)) {
        return Response.json({ error: 'Unknown policyVersion' }, { status: 400 });
      }

      // 1. Validate content quality
      const result = await validateEvidence({ content }, { policyVersion });

      // 2. Build audit record (shape-compatible with writeRecord)
      const namespace = `content:${contentId}`;
      const record = toAuditPayload(result, { contentId, namespace });

      // 3. Append it. If this throws, the request fails and no result is returned.
      const audit = await chainFor(namespace).append(record);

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
      const namespace = decodeURIComponent(chainMatch[1]);
      const records = await getRecords(env, namespace);
      return Response.json({ namespace, record_count: records.length, records });
    }

    // GET /verify/:namespace
    const verifyMatch = url.pathname.match(/^\/verify\/(.+)$/);
    if (req.method === 'GET' && verifyMatch) {
      const namespace = decodeURIComponent(verifyMatch[1]);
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
