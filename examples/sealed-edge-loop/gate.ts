import {
  createEvaluationReceipt,
  runEval,
  sha256Canonical,
  type EvalCase,
  type EvaluationReceiptArtifact,
} from '@stackbilt/evals';
import type { EvidenceCitation, ValidationResult } from '@stackbilt/evidence-core';

export interface Candidate {
  text: string;
  validation: ValidationResult;
  library: EvidenceCitation[];
}

const MAX_CHARS = 20_000;

/** Plain SHA-256 of the UTF-8 text, so anyone holding the output can recompute it. */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Drop what follows a URL in prose: an unmatched `)`, then punctuation or emphasis. */
function trimUrl(raw: string): string {
  let depth = 0;
  let end = raw.length;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '(') depth++;
    if (raw[i] === ')' && --depth < 0) {
      end = i;
      break;
    }
  }
  return raw.slice(0, end).replace(/[.,;:!?*_~`]+$/, '');
}

/** Everything that would act as a link: bare URLs, markdown targets and references. */
function links(text: string): string[] {
  const patterns = [
    /(https?:[^\s<>"'[\]]+)/gi,
    /\]\(\s*<?([^\s<>"'[\]]+)/g,
    /^ {0,3}\[[^\]]+\]:\s*<?([^\s<>]+)/gm,
  ];
  return patterns.flatMap((pattern) => [...text.matchAll(pattern)].map((match) => trimUrl(match[1])));
}

function normalize(url: string): string | null {
  try {
    return new URL(url).href;
  } catch {
    return null;
  }
}

/** Reasons the text's links break the sourcing rule. Empty when they don't. */
export function sourceProblems(text: string, library: EvidenceCitation[]): string[] {
  const known = new Set(library.map((citation) => normalize(citation.url)).filter((url) => url !== null));
  const found = [...new Set(links(text))];
  const isKnown = (url: string) => known.has(normalize(url) ?? '');
  const problems = found.filter((url) => !isKnown(url)).map((url) => `Not an approved source: ${url}`);
  if (!found.some(isKnown)) problems.push('Link to at least one approved source');
  return problems;
}

/** Each check is one eval case. Add a check here and a case below. */
const CHECKS: Record<string, (candidate: Candidate) => boolean> = {
  'no-evidence-gaps': ({ validation }) => !validation.hasGaps,
  'cites-only-library-sources': ({ text, library }) => sourceProblems(text, library).length === 0,
  'within-length-limit': ({ text }) => text.length > 0 && text.length <= MAX_CHARS,
};

const CASES: EvalCase<boolean>[] = [
  { id: '6f1c1f0e-3f0b-4b52-9a55-0d6a3a5f0001', input: 'no-evidence-gaps', expected: true },
  { id: '6f1c1f0e-3f0b-4b52-9a55-0d6a3a5f0002', input: 'cites-only-library-sources', expected: true },
  { id: '6f1c1f0e-3f0b-4b52-9a55-0d6a3a5f0003', input: 'within-length-limit', expected: true },
];

/**
 * Run the checks against the finished text and issue a receipt for the result.
 * The gate decision comes from the measured report, never from a constant.
 */
export async function evaluate(
  candidate: Candidate,
  subject: { name: string; version: string; commit?: string },
): Promise<EvaluationReceiptArtifact> {
  const report = await runEval<boolean>(
    CASES,
    async (name) => CHECKS[name](candidate),
    'sealed-edge-loop/output-checks',
    { runner: `${subject.name}@${subject.version}` },
  );
  const failed = report.failures.map((failure) => failure.input);

  return createEvaluationReceipt(report, {
    evaluation: {
      name: 'output-checks',
      version: '1.0.0',
      datasetDigest: await sha256Canonical(CASES),
    },
    subject: { ...subject, artifactDigest: await sha256Hex(candidate.text) },
    gate: {
      decision: failed.length === 0 ? 'allow' : 'block',
      policy: 'all-output-checks-pass',
      reasons: failed.length === 0 ? ['all checks passed'] : failed.map((name) => `failed: ${name}`),
    },
  });
}
