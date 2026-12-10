import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { DestinationWrite } from '../../packages/data-provider/src/protectionPolicy.ts';
import {
  decideDestinationWrite,
  destinationPolicyVersion,
} from '../../packages/data-provider/src/protectionPolicy.ts';

type Route = Readonly<Pick<DestinationWrite, 'destination' | 'scope'>>;

// Collector fanout and direct writes are separate routes. A passing collector check
// does not cover SDK media, scores, or any newly discovered exporter.
const routes: ReadonlyMap<string, Route> = new Map([
  ['host.otlp.traces', { destination: 'trace_export', scope: 'central' }],
  ['host.otlp.logs', { destination: 'logs', scope: 'central' }],
  ['host.winston', { destination: 'logs', scope: 'central' }],
  ['sdk.langfuse.traces.central', { destination: 'trace_export', scope: 'central' }],
  ['sdk.langfuse.traces.tenant', { destination: 'trace_export', scope: 'tenant' }],
  ['sdk.langfuse.media.central', { destination: 'trace_export', scope: 'central' }],
  ['sdk.langfuse.media.tenant', { destination: 'trace_export', scope: 'tenant' }],
  ['langfuse.scores.central', { destination: 'trace_export', scope: 'central' }],
  ['langfuse.scores.tenant', { destination: 'trace_export', scope: 'tenant' }],
]);

type Problem =
  | 'invalid_inventory'
  | 'policy_version_mismatch'
  | 'invalid_sink'
  | 'duplicate_sink'
  | 'unmapped_sink'
  | 'missing_route'
  | 'protected_write_not_withheld';

type Report = { ok: true; checked: number } | { ok: false; problems: Problem[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/** Offline preflight of a complete inventory. A pass is not deployment evidence. */
export function verifyManagedSinks(inventory: unknown): Report {
  if (!isRecord(inventory) || !Array.isArray(inventory.sinks)) {
    return { ok: false, problems: ['invalid_inventory'] };
  }
  if (inventory.policyVersion !== destinationPolicyVersion) {
    return { ok: false, problems: ['policy_version_mismatch'] };
  }

  const checked = new Set<string>();
  const covered = new Set<string>();
  const problems = new Set<Problem>();
  for (const sink of inventory.sinks) {
    if (
      !isRecord(sink) ||
      typeof sink.id !== 'string' ||
      !/^[a-z0-9][a-z0-9._-]{0,127}$/.test(sink.id) ||
      typeof sink.route !== 'string' ||
      typeof sink.protectedWrite !== 'string'
    ) {
      problems.add('invalid_sink');
      continue;
    }
    if (checked.has(sink.id)) problems.add('duplicate_sink');
    checked.add(sink.id);
    const route = routes.get(sink.route);
    if (!route) {
      problems.add('unmapped_sink');
      continue;
    }
    covered.add(sink.route);
    const decision = decideDestinationWrite({
      ...route,
      source: 'system_metadata',
      payload: 'safe_metadata',
      binding: { tenantId: 'dry-run-tenant', scopeId: sink.id, writeId: 'dry-run' },
    });
    // The inventory is not evidence of a release grant or of destination retention.
    if (decision.ok || sink.protectedWrite !== 'withheld') {
      problems.add('protected_write_not_withheld');
    }
  }
  if (covered.size !== routes.size) problems.add('missing_route');
  return problems.size
    ? { ok: false, problems: [...problems] }
    : { ok: true, checked: checked.size };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let report: Report;
  try {
    if (process.argv.length !== 3) throw new Error('Expected one local inventory file');
    report = verifyManagedSinks(JSON.parse(readFileSync(process.argv[2], 'utf8')));
  } catch {
    report = { ok: false, problems: ['invalid_inventory'] };
  }
  // Do not include inventory fields or parser errors, which can contain secrets.
  console.log(JSON.stringify(report));
  if (!report.ok) process.exitCode = 1;
}
