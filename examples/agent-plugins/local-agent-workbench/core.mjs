import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod/v4';

const small = z.string().trim().min(1).max(240);
const text = z.string().min(1).max(16_384);
const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/);
const hex = z.string().regex(/^[a-f0-9]{64}$/);
const dateTime = z.iso.datetime();
const strict = (shape) => z.object(shape).strict();

const redactionRules = [
  ['url', /\b(?:https?|file|ftp):\/\/[^\s<>"']+/giu],
  ['email', /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu],
  ['ip', /\b(?:\d{1,3}\.){3}\d{1,3}\b/g],
  [
    'secret',
    /\b(?:password|passwd|secret|token|api[_ -]?key)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu,
  ],
  [
    'credential',
    /\b(?:Bearer\s+[A-Za-z0-9._~+\/-]+|(?:sk|ghp|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{8,})\b/giu,
  ],
];

/** Best-effort preview scrubber, not a DLP guarantee. The user must review before export. */
export function redact(value) {
  let result = value;
  let count = 0;
  for (const [kind, pattern] of redactionRules) {
    result = result.replace(pattern, () => {
      count++;
      return `[REDACTED:${kind}]`;
    });
  }
  return { text: result, count };
}

export const preferenceSchema = strict({
  prompt: text,
  chosen: text,
  rejected: text,
  domain: small.optional(),
});

export function reviewPreference(input) {
  const { prompt, chosen, rejected, domain } = preferenceSchema.parse(input);
  const fields = [prompt, chosen, rejected, domain ?? 'general'].map(redact);
  if (fields[1].text.trim() === fields[2].text.trim()) {
    throw new Error('PAIR_NOT_DISTINCT');
  }
  return {
    kind: 'preference',
    schemaVersion: 1,
    status: 'candidate_not_approved',
    redactions: fields.reduce((total, field) => total + field.count, 0),
    record: {
      prompt: fields[0].text,
      chosen: fields[1].text,
      rejected: fields[2].text,
      domain: fields[3].text,
    },
    limitations:
      'Review all fields for sensitive information. This is not consent, training, or proof of quality.',
  };
}

const criterionSchema = strict({ id: identifier, description: small });
const evidenceSchema = strict({ criterionId: identifier, description: small });
const states = ['planned', 'working', 'blocked', 'ready_for_review'];
const stateSchema = z.enum(states);
const orderSchema = strict({
  schemaVersion: z.literal(1),
  id: z.uuid(),
  revision: z.number().int().min(0).max(10_000),
  title: small,
  objective: text,
  criteria: z.array(criterionSchema).min(1).max(20),
  evidence: z.array(evidenceSchema).max(20),
  state: stateSchema,
  createdAt: dateTime,
  updatedAt: dateTime,
});
export const createOrderSchema = strict({
  title: small,
  objective: text,
  acceptanceCriteria: z.array(small).min(1).max(20),
});
export const advanceOrderSchema = strict({
  order: orderSchema,
  state: stateSchema,
  evidence: z.array(evidenceSchema).max(20).default([]),
  expectedRevision: z.number().int().min(0).max(10_000),
});

function unique(values) {
  return new Set(values).size === values.length;
}

function checkOrder(order) {
  const ids = order.criteria.map((criterion) => criterion.id);
  const evidenceIds = order.evidence.map((entry) => entry.criterionId);
  if (!unique(ids) || !unique(evidenceIds) || evidenceIds.some((id) => !ids.includes(id))) {
    throw new Error('INVALID_EVIDENCE');
  }
  if (order.state === 'ready_for_review' && evidenceIds.length !== ids.length) {
    throw new Error('MISSING_EVIDENCE');
  }
}
function orderResult(order) {
  return {
    kind: 'work_order',
    record: order,
    reportedCriteria: order.evidence.length,
    totalCriteria: order.criteria.length,
    limitations:
      'Portable, caller-carried record. Evidence is self-reported; no shared storage, external execution or automatic sign-off.',
  };
}

export function createWorkOrder(input, now = () => new Date(), id = randomUUID) {
  const args = createOrderSchema.parse(input);
  if (!unique(args.acceptanceCriteria)) throw new Error('DUPLICATE_CRITERION');
  const timestamp = now().toISOString();
  return orderResult(
    orderSchema.parse({
      schemaVersion: 1,
      id: id(),
      revision: 0,
      title: args.title,
      objective: args.objective,
      criteria: args.acceptanceCriteria.map((description, i) => ({ id: `c${i + 1}`, description })),
      evidence: [],
      state: 'planned',
      createdAt: timestamp,
      updatedAt: timestamp,
    }),
  );
}
const transitions = {
  planned: ['working', 'blocked'],
  working: ['working', 'blocked', 'ready_for_review'],
  blocked: ['working', 'blocked'],
  ready_for_review: ['working'],
};

export function advanceWorkOrder(input, now = () => new Date()) {
  const { order, state, evidence, expectedRevision } = advanceOrderSchema.parse(input);
  checkOrder(order);
  if (order.revision !== expectedRevision || order.revision >= 10_000) {
    throw new Error('REVISION_MISMATCH');
  }
  if (!transitions[order.state].includes(state)) throw new Error('INVALID_TRANSITION');
  if (!unique(evidence.map((entry) => entry.criterionId))) throw new Error('INVALID_EVIDENCE');
  const merged = new Map(order.evidence.map((entry) => [entry.criterionId, entry]));
  for (const entry of evidence) merged.set(entry.criterionId, entry);
  const next = orderSchema.parse({
    ...order,
    revision: order.revision + 1,
    state,
    evidence: [...merged.values()],
    updatedAt: now().toISOString(),
  });
  checkOrder(next);
  return orderResult(next);
}

const proseRules = [
  {
    id: 'hype',
    lang: 'en',
    pattern:
      /\b(?:groundbreaking|game[- ]changing|cutting[- ]edge|revolutionary|unlock the full potential)\b/giu,
  },
  {
    id: 'filler',
    lang: 'en',
    pattern:
      /\b(?:in today['’]s digital age|it is worth noting|it is important to note|in conclusion|delve into)\b/giu,
  },
  {
    id: 'hype',
    lang: 'de',
    pattern:
      /(?<![\p{L}\p{N}])(?:bahnbrechend\p{L}*|maßgeschneidert\p{L}*|revolutionär\p{L}*|auf das nächste Level)(?![\p{L}\p{N}])/giu,
  },
  {
    id: 'filler',
    lang: 'de',
    pattern:
      /(?<![\p{L}\p{N}])(?:in der heutigen digitalen Welt|es ist wichtig zu betonen|tauchen wir ein|abschließend lässt sich sagen)(?![\p{L}\p{N}])/giu,
  },
];
export const lintSchema = strict({ text, language: z.enum(['en', 'de', 'both']).default('both') });
export function lintProse(input) {
  const args = lintSchema.parse(input);
  const candidates = proseRules
    .filter((rule) => args.language === 'both' || args.language === rule.lang)
    .flatMap((rule) =>
      [...args.text.matchAll(rule.pattern)].map((match) => ({
        rule: rule.id,
        language: rule.lang,
        start: match.index,
        end: match.index + match[0].length,
        match: match[0],
      })),
    );
  candidates.sort((a, b) => a.start - b.start || b.end - a.end);
  const findings = [];
  for (const hit of candidates) {
    if (findings.length >= 100) break;
    if (findings.length === 0 || findings.at(-1).end <= hit.start) findings.push(hit);
  }
  return {
    kind: 'prose_lint',
    text: args.text,
    findings,
    findingLimitReached: candidates.length > findings.length,
    limitations:
      'Illustrative rule-based style diagnostics only; not an authorship detector or factual accuracy score.',
  };
}

const sourceSchema = strict({ id: identifier, title: small, text });
const quoteSchema = strict({
  sourceId: identifier,
  quote: z.string().min(1).max(2_000),
  claim: small,
});
export const evidenceCheckSchema = strict({
  sources: z.array(sourceSchema).min(1).max(10),
  quotations: z.array(quoteSchema).min(1).max(30),
});
export function checkEvidence(input) {
  const { sources, quotations } = evidenceCheckSchema.parse(input);
  if (!unique(sources.map((source) => source.id))) throw new Error('DUPLICATE_SOURCE');
  if (sources.reduce((n, source) => n + source.text.length, 0) > 65_536) {
    throw new Error('INPUT_LIMIT');
  }
  const lookup = new Map(sources.map((source) => [source.id, source]));
  const checks = quotations.map(({ sourceId, quote, claim }) => {
    const source = lookup.get(sourceId);
    if (!source) return { sourceId, claim, quote, status: 'unknown_source', matches: [] };
    const matches = [];
    let cursor = 0;
    for (;;) {
      const start = source.text.indexOf(quote, cursor);
      if (start === -1) break;
      matches.push({ start, end: start + quote.length });
      if (matches.length === 20) break;
      cursor = start + 1;
    }
    const status =
      matches.length === 0 ? 'not_found' : matches.length === 1 ? 'exact_match' : 'ambiguous';
    return {
      sourceId,
      title: source.title,
      claim,
      quote,
      status,
      matches,
      sourceDigest: createHash('sha256').update(source.text, 'utf8').digest('hex'),
    };
  });
  return {
    kind: 'evidence_check',
    checks,
    limitations:
      'Exact UTF-16 offsets in caller-supplied text. A match does not establish truth, source authenticity, semantic support or authorization.',
  };
}

export const receiptSchema = strict({
  requestId: identifier,
  requestedModel: small,
  servedModel: small.optional(),
  routingPolicy: small.optional(),
  outcome: z.enum(['succeeded', 'failed', 'unknown']),
  inputTokens: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  outputTokens: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  fallbackCount: z.number().int().nonnegative().max(100).optional(),
  sourceDigest: hex.optional(),
});
export function inspectReceipt(input) {
  const args = receiptSchema.parse(input);
  const record = {
    requestId: redact(args.requestId).text,
    requestedModel: redact(args.requestedModel).text,
    servedModel: args.servedModel === undefined ? null : redact(args.servedModel).text,
    routingPolicy: args.routingPolicy === undefined ? null : redact(args.routingPolicy).text,
    outcome: args.outcome,
    inputTokens: args.inputTokens ?? null,
    outputTokens: args.outputTokens ?? null,
    fallbackCount: args.fallbackCount ?? null,
    sourceDigest: args.sourceDigest ?? null,
  };
  return {
    kind: 'execution_receipt',
    schemaVersion: 1,
    record,
    digest: createHash('sha256').update(JSON.stringify(record)).digest('hex'),
    assurance: 'caller_declared_not_verified',
    limitations:
      'No live routing observation. Missing data remains unknown; a digest is not a signature or proof of runtime execution.',
  };
}

export const tools = [
  [
    'review_preference',
    'Review a redacted preference pair without recording consent or initiating training.',
    preferenceSchema,
    reviewPreference,
  ],
  [
    'create_work_order',
    'Create a portable work order with acceptance criteria.',
    createOrderSchema,
    createWorkOrder,
  ],
  [
    'advance_work_order',
    'Validate a caller-carried work order transition and self-reported evidence.',
    advanceOrderSchema,
    advanceWorkOrder,
  ],
  [
    'lint_prose',
    'Identify a bounded set of English/German style patterns without claims about authorship.',
    lintSchema,
    lintProse,
  ],
  [
    'check_evidence',
    'Check exact quotations against explicitly supplied document text.',
    evidenceCheckSchema,
    checkEvidence,
  ],
  [
    'inspect_receipt',
    'Inspect caller-declared execution metadata, not trusted provider telemetry.',
    receiptSchema,
    inspectReceipt,
  ],
];
