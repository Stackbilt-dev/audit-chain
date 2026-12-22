import { GENESIS_HASH, verifyChain, writeRecord, type AuditBindings } from '@stackbilt/audit-chain';
import { defineContract } from '@stackbilt/contracts';
import { toEvaluationAuditEvent } from '@stackbilt/evals';
import {
  validateEvidence,
  type EvidencePolicy,
  type MergeableEvidence,
} from '@stackbilt/evidence-core';
import { toAuditPayload } from '@stackbilt/evidence-core/audit';
import { ConsoleTraceExporter, Redactor, Tracer, createLogger } from '@stackbilt/worker-observability';
import { z } from 'zod';
import { compileBrief } from './context';
import { evaluate, sha256Hex, sourceProblems } from './gate';

const SERVICE = { name: 'sealed-edge-loop', version: '1.0.0' };
const MAX_REDRAFTS = 1;

export interface Env extends AuditBindings {
  /** Full 40-character commit SHA, set at deploy time. Left out of the receipt when unset. */
  COMMIT_SHA?: string;
}

export interface Dependencies {
  /** Return the verified caller ID, or null. Never read identity from the request body. */
  authenticate(request: Request, env: Env): Promise<string | null>;
  /** Call the model. `missing` lists what was wrong with the previous draft. */
  generate(
    input: { brief: string; prompt: string; evidence: MergeableEvidence; missing: string[] },
    env: Env,
  ): Promise<string>;
  /** Human-verified sources only. */
  library: MergeableEvidence;
}

type AuditEvent = Omit<Parameters<typeof writeRecord>[1], 'chainHead'>;

const TaskOutput = z.strictObject({
  text: z.string(),
  author: z.string(),
  lastUpdated: z.iso.datetime(),
  aiDisclosure: z.string(),
});
const TaskInput = z.strictObject({ taskId: z.uuid(), prompt: z.string().min(10).max(4_000) });

export const AgentTaskContract = defineContract({
  name: 'AgentTask',
  version: '1.0.0',
  description: 'Schema and authority for edge agent task requests',
  schema: TaskInput,
  operations: { execute: { input: TaskInput, output: TaskOutput } },
  surfaces: {},
  authority: { execute: { requires: 'authenticated' } },
});

/**
 * Only requirements an AI writer can meet truthfully. The built-in Google presets
 * also ask for case studies and first-hand experience; a redraft loop pointed at
 * those rewards the model for inventing them.
 */
const POLICY: EvidencePolicy = {
  version: 'ai_writer_v1',
  name: 'AI writer: sourced and disclosed',
  requirements: {
    experience: {},
    expertise: { minCitations: 1 },
    authoritativeness: {
      requiresAuthorByline: true,
      requiresAuthorBio: false,
      requiresExternalValidation: false,
    },
    trustworthiness: {
      requiresLastUpdated: true,
      requiresAIDisclosure: true,
      requiresSourceAttribution: true,
    },
  },
};

export function createWorker(deps: Dependencies) {
  return {
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
      const url = new URL(request.url);
      const redactor = new Redactor();
      const logger = createLogger({ service: SERVICE.name, redactor });
      const tracer = new Tracer({ service: SERVICE.name, export: new ConsoleTraceExporter(), redactor });
      const span = tracer.startTrace(`${request.method} ${url.pathname}`);

      const traceId = span.getContext().traceId;
      const run: Run = { stage: 'route', traceId };

      const route = async (): Promise<Response> => {
        const verify = url.pathname.match(/^\/verify\/([0-9a-f-]{36})$/);
        if (request.method === 'GET' && verify) return verifyRun(request, env, deps, run, verify[1]);
        if (request.method === 'POST' && url.pathname === '/tasks') return runTask(request, env, deps, run);
        return Response.json({ error: 'not found' }, { status: 404 });
      };

      try {
        const response = await route();
        span.setAttributes({ 'http.status_code': response.status });
        if (response.status >= 400) {
          span.setStatus('error');
          logger.warn('request refused', { status: response.status, stage: run.stage, traceId });
        }
        return response;
      } catch (error) {
        // Covers a failed audit write: the caller gets no output without its audit trail.
        // Redactor masks by field name, so a secret inside an error message or stack
        // would be logged. Record where it failed and the error type instead.
        const errorType = error instanceof Error ? error.name : typeof error;
        span.setStatus('error').setAttributes({ 'http.status_code': 500, stage: run.stage, errorType });
        logger.error('request aborted', undefined, { stage: run.stage, errorType, traceId });
        return Response.json({ error: 'request aborted', trace_id: traceId }, { status: 500 });
      } finally {
        span.end();
        ctx.waitUntil(tracer.flush());
      }
    },
  } satisfies ExportedHandler<Env>;
}

/** What a request was doing, for telemetry when it is refused or fails. */
interface Run {
  stage: 'route' | 'authenticate' | 'parse' | 'context' | 'generate' | 'evaluate' | 'audit' | 'verify';
  traceId: string;
}

async function runTask(
  request: Request,
  env: Env,
  deps: Dependencies,
  run: Run,
): Promise<Response> {
  // 1. Authority, then schema. A contract declares both; the Worker has to enforce them.
  run.stage = 'authenticate';
  const caller = await deps.authenticate(request, env);
  if (AgentTaskContract.authority.execute.requires !== 'public' && !caller) {
    return Response.json({ error: 'unauthorized' }, { status: 401 });
  }
  run.stage = 'parse';
  const body = await request.json().catch(() => undefined);
  const input = TaskInput.safeParse(body);
  if (!input.success) {
    return Response.json({ error: 'invalid request', issues: input.error.issues }, { status: 400 });
  }
  const { taskId, prompt } = input.data;

  // 2. Context: only the ADF modules this prompt triggers.
  run.stage = 'context';
  const context = compileBrief(prompt);

  // 3. Generate, check, and redraft at most MAX_REDRAFTS times. The validator reads
  // the text, so a library source counts only once the model has written it in.
  run.stage = 'generate';
  const library = deps.library.citations ?? [];
  const draft = async (missing: string[]) => {
    const text = await deps.generate(
      { brief: context.brief, prompt, evidence: deps.library, missing },
      env,
    );
    const output: z.infer<typeof TaskOutput> = {
      text,
      author: SERVICE.name,
      lastUpdated: new Date().toISOString(),
      aiDisclosure: 'Generated by AI',
    };
    const validation = await validateEvidence(output, { policy: POLICY });
    const problems = [...validation.gaps.map((gap) => gap.message), ...sourceProblems(text, library)];
    return { output, validation, problems };
  };
  let redrafts = 0;
  let result = await draft([]);
  while (result.problems.length > 0 && redrafts < MAX_REDRAFTS) {
    redrafts++;
    result = await draft(result.problems);
  }
  const { output, validation } = result;

  // 4. Evaluate the final text. The gate decision follows from the measured result.
  run.stage = 'evaluate';
  const receipt = await evaluate(
    { text: output.text, validation, library },
    { ...SERVICE, ...(env.COMMIT_SHA && { commit: env.COMMIT_SHA }) },
  );
  const allowed = receipt.receipt.gate.decision === 'allow';

  // 5. Seal the run, allowed or blocked. Each run gets its own namespace, so two
  // requests can never extend the same head and branch the chain.
  run.stage = 'audit';
  const runId = crypto.randomUUID();
  const namespace = `agent-run:${runId}`;
  const actor = `user:${caller ?? 'anonymous'}`;
  const metadata = { task_id: taskId, trace_id: run.traceId };
  const events: AuditEvent[] = [
    toAuditPayload(validation, {
      contentId: runId,
      namespace,
      actor,
      contentHash: await sha256Hex(output.text),
    }),
    toEvaluationAuditEvent(receipt, { namespace, actor }),
    {
      namespace,
      actor,
      event_type: allowed ? 'evidence.publish.allowed' : 'evidence.publish.blocked',
      payload: {
        contentId: runId,
        policyVersion: validation.policyVersion,
        receiptDigest: receipt.digest,
        reasons: receipt.receipt.gate.reasons,
        redrafts,
        contextModules: context.modules,
      },
    },
  ];
  let chainHead = GENESIS_HASH;
  for (const event of events) {
    ({ newChainHead: chainHead } = await writeRecord(env, {
      ...event,
      metadata: { ...event.metadata, ...metadata },
      chainHead,
    }));
  }

  const audit = {
    run_id: runId,
    trace_id: run.traceId,
    chain_head: chainHead,
    record_count: events.length,
    receipt_digest: receipt.digest,
  };
  if (!allowed) {
    return Response.json(
      { error: 'blocked by evaluation gate', reasons: receipt.receipt.gate.reasons, audit },
      { status: 422 },
    );
  }
  return Response.json({ output, audit });
}

async function verifyRun(
  request: Request,
  env: Env,
  deps: Dependencies,
  run: Run,
  runId: string,
): Promise<Response> {
  run.stage = 'authenticate';
  if (!(await deps.authenticate(request, env))) {
    return Response.json({ error: 'unauthorized' }, { status: 401 });
  }
  run.stage = 'verify';
  const params = new URL(request.url).searchParams;
  const expectedChainHead = params.get('head');
  const expectedRecordCount = Number(params.get('count'));
  if (!expectedChainHead || !Number.isInteger(expectedRecordCount) || expectedRecordCount < 1) {
    return Response.json({ error: 'head and count query parameters are required' }, { status: 400 });
  }
  // Return only the verdict: verifyChain()'s error text contains the real chain head.
  const { valid } = await verifyChain(env, `agent-run:${runId}`, { expectedChainHead, expectedRecordCount });
  return Response.json({ valid }, { status: valid ? 200 : 409 });
}

/** Deploying this file as is rejects every task: both functions are yours to supply. */
export default createWorker({
  authenticate: async () => null,
  generate: async () => {
    throw new Error('connect a model');
  },
  library: {},
});
