import { AsyncLocalStorage } from 'async_hooks';
import { logger, FINDING_LOG } from '@librechat/data-schemas';
import type { FilterPiiAction } from 'librechat-data-provider';
import type { ContentFieldMap, ContentProvenance, ContentSource } from './types';

export interface AuditFindingMetadata {
  readonly action: FilterPiiAction;
  readonly detectorId: string;
  readonly ruleId: string;
  readonly label: string;
  readonly source: ContentSource;
  readonly field: ContentFieldMap[ContentSource];
  readonly provenance: ContentProvenance;
}

interface AggregatedAuditFinding {
  readonly metadata: AuditFindingMetadata;
  occurrences: number;
}

interface AuditFindingAggregation {
  readonly findings: Map<string, AggregatedAuditFinding>;
  untrackedOccurrences: number;
  /**
   * A request-scoped aggregation outlives each inspection pass within the
   * request: inspection scopes nested inside it flush only their own delta,
   * and the fragment hashes below keep a later pass over the same content
   * from reporting the same finding again.
   */
  readonly requestScoped: boolean;
  /** Set once the request scope has flushed for the last time. */
  closed: boolean;
  /** Hashes of fragments already inspected for audit rules, by rule key. */
  readonly inspectedFragmentHashes: Map<string, Set<string>>;
}

/**
 * Audit metadata carries no inspected content, so its cardinality is bounded by
 * the configured rules rather than by the text they match. The cap only guards
 * against an unforeseen source of distinct keys.
 */
const MAX_AGGREGATED_AUDIT_FINDINGS = 1_024;

const auditAggregationStorage = new AsyncLocalStorage<AuditFindingAggregation>();

/** Serialized rather than joined: configured rule ids and labels may contain any character. */
function aggregationKey(metadata: AuditFindingMetadata): string {
  return JSON.stringify([
    metadata.action,
    metadata.detectorId,
    metadata.ruleId,
    metadata.label,
    metadata.source,
    metadata.field,
    metadata.provenance,
  ]);
}

function emitAuditFinding(metadata: AuditFindingMetadata, occurrences: number): void {
  const auditMetadata = { ...metadata, occurrences };
  logger.info(`[content-filter] Audit-only finding ${JSON.stringify(auditMetadata)}`, {
    ...auditMetadata,
    [FINDING_LOG]: true,
  });
}

function flushAuditFindings(aggregation: AuditFindingAggregation): void {
  for (const { metadata, occurrences } of aggregation.findings.values()) {
    emitAuditFinding(metadata, occurrences);
  }
  aggregation.findings.clear();
  const { untrackedOccurrences } = aggregation;
  if (untrackedOccurrences === 0) {
    return;
  }
  aggregation.untrackedOccurrences = 0;
  const untrackedMetadata = {
    action: 'audit',
    untrackedOccurrences,
    trackedFindings: MAX_AGGREGATED_AUDIT_FINDINGS,
  };
  logger.info(
    `[content-filter] Audit-only findings untracked ${JSON.stringify(untrackedMetadata)}`,
    { ...untrackedMetadata, [FINDING_LOG]: true },
  );
}

/**
 * Reports an audit-only finding. Within an aggregation scope the finding is
 * counted and reported once per distinct rule/source/field/provenance key when
 * the scope ends, so caller-supplied content cannot turn a single request into
 * one log write per matching fragment.
 */
export function recordAuditFinding(metadata: AuditFindingMetadata): void {
  const aggregation = auditAggregationStorage.getStore();
  if (aggregation == null || aggregation.closed) {
    emitAuditFinding(metadata, 1);
    return;
  }
  const key = aggregationKey(metadata);
  const aggregated = aggregation.findings.get(key);
  if (aggregated != null) {
    aggregated.occurrences += 1;
    return;
  }
  if (aggregation.findings.size >= MAX_AGGREGATED_AUDIT_FINDINGS) {
    aggregation.untrackedOccurrences += 1;
    return;
  }
  aggregation.findings.set(key, { metadata, occurrences: 1 });
}

function createAuditFindingAggregation(requestScoped = false): AuditFindingAggregation {
  return {
    findings: new Map<string, AggregatedAuditFinding>(),
    untrackedOccurrences: 0,
    requestScoped,
    closed: false,
    inspectedFragmentHashes: new Map<string, Set<string>>(),
  };
}

/**
 * Hashes of the fragments already inspected under one audit rule in the
 * current aggregation scope, or `null` outside a scope. A chat request
 * inspects the same message at several stages (request filter, then each
 * model-bound pass); sharing this set across those stages is what keeps one
 * match from being reported once per stage. Hashes rather than text, so no
 * inspected content is retained for the life of the scope.
 */
export function getAuditInspectedFragmentHashes(ruleKey: string): Set<string> | null {
  const aggregation = auditAggregationStorage.getStore();
  if (aggregation == null || aggregation.closed) {
    return null;
  }
  let hashes = aggregation.inspectedFragmentHashes.get(ruleKey);
  if (hashes == null) {
    hashes = new Set<string>();
    aggregation.inspectedFragmentHashes.set(ruleKey, hashes);
  }
  return hashes;
}

export interface RequestAuditAggregationScope {
  run<T>(inspect: () => T): T;
  /** Flushes anything not yet reported and closes the scope. Idempotent. */
  flush(): void;
}

/**
 * Opens the aggregation scope for one HTTP request. Inspection scopes opened
 * inside it report their delta as they complete; anything recorded outside
 * an inspection scope is reported by {@link RequestAuditAggregationScope.flush}
 * when the response ends. Returns `null` when a scope is already active, so
 * nested request middleware reuses the outermost one.
 */
export function createRequestAuditAggregationScope(): RequestAuditAggregationScope | null {
  const existing = auditAggregationStorage.getStore();
  if (existing != null && !existing.closed) {
    return null;
  }
  const aggregation = createAuditFindingAggregation(true);
  return {
    run: (inspect) => auditAggregationStorage.run(aggregation, inspect),
    flush: () => {
      if (aggregation.closed) {
        return;
      }
      aggregation.closed = true;
      flushAuditFindings(aggregation);
      aggregation.inspectedFragmentHashes.clear();
    },
  };
}

/**
 * Bounds audit logging for one inspection pass over caller-supplied content.
 * Nested scopes reuse the outermost aggregation, so a single request reports
 * each distinct audit finding once, with its occurrence count, on completion.
 * Inside a request scope the pass instead flushes its own delta on completion,
 * so findings are reported as each stage runs rather than at response end;
 * fragments a previous stage already inspected are not reported again.
 */
export async function aggregateAuditFindings<T>(inspect: () => Promise<T>): Promise<T> {
  const existing = auditAggregationStorage.getStore();
  if (existing != null && !existing.closed) {
    if (!existing.requestScoped) {
      return inspect();
    }
    try {
      return await inspect();
    } finally {
      flushAuditFindings(existing);
    }
  }
  const aggregation = createAuditFindingAggregation();
  try {
    return await auditAggregationStorage.run(aggregation, inspect);
  } finally {
    flushAuditFindings(aggregation);
  }
}

/** Synchronous counterpart of {@link aggregateAuditFindings}. */
export function aggregateAuditFindingsSync<T>(inspect: () => T): T {
  const existing = auditAggregationStorage.getStore();
  if (existing != null && !existing.closed) {
    if (!existing.requestScoped) {
      return inspect();
    }
    try {
      return inspect();
    } finally {
      flushAuditFindings(existing);
    }
  }
  const aggregation = createAuditFindingAggregation();
  try {
    return auditAggregationStorage.run(aggregation, inspect);
  } finally {
    flushAuditFindings(aggregation);
  }
}
