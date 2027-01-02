export type Intervention = 'input' | 'output';

function field(value: unknown, key: string): unknown {
  return value != null && typeof value === 'object' ? Reflect.get(value, key) : undefined;
}

/** Inspect policy actions only. A trace can also contain unfiltered model text. */
function hasBlock(value: unknown): boolean {
  if (value == null || typeof value !== 'object') return false;
  return (
    field(value, 'action') === 'BLOCKED' || Object.values(value).some((item) => hasBlock(item))
  );
}

/** ConverseStream puts the stop and trace in separate events. The SDK merges both at model end. */
export function bedrockIntervention(
  meta?: Record<string, unknown>,
  tokens?: number,
  mode?: string,
): Intervention | undefined {
  const reason = field(meta?.messageStop, 'stopReason') ?? meta?.stopReason;
  if (reason !== 'guardrail_intervened') return;
  const guardrail = field(meta?.trace ?? field(meta?.metadata, 'trace'), 'guardrail');
  const input = field(guardrail, 'inputAssessment');
  const output = field(guardrail, 'outputAssessments');
  if (hasBlock(input)) return 'input';
  if (hasBlock(output)) return 'output';
  if (guardrail) return;
  // Without a trace, a zero count can also mean a blocked answer. Prefer a
  // usable chat in that case. Async streams cannot mask partial output.
  const generated = field(meta?.usage ?? field(meta?.metadata, 'usage'), 'outputTokens') ?? tokens;
  if (typeof generated !== 'number' || generated <= 0) return 'input';
  if (mode === 'async' && meta?.messageStop) return 'output';
}

/** Only an authoritative finish can clear a previous decision on the same reply. */
export function providerBlockFields(
  sink?: { intervention?: Intervention },
  unfinished = false,
): { providerBlock?: Intervention | null } {
  if (!sink || (unfinished === true && !sink.intervention)) return {};
  return { providerBlock: sink.intervention ?? null };
}

type Row = {
  messageId: string;
  parentMessageId?: string | null;
  isCreatedByUser?: boolean;
  isUserSubmitted?: boolean;
  metadata?: unknown;
  providerBlock?: string | null;
};

/** A single request can supply several rows, including assistant-role inputs.
 * A caller tool result also consumes the prior reply that requested it. */
export function beforeBlockedTurn<T extends Row>(
  reply: T,
  byId: ReadonlyMap<string | undefined, T>,
  skipped: Set<string>,
): string | null | undefined {
  let id = reply.parentMessageId;
  if (reply.providerBlock !== 'input') return id;
  let call: unknown;
  while (id && !skipped.has(id)) {
    const row = byId.get(id);
    if (!row) break;
    const input = row.isUserSubmitted && field(row.metadata, 'responseInputRole');
    if (!row.isCreatedByUser && !input && call !== id) break;
    skipped.add(id);
    call = input && field(field(row.metadata, 'responseClientToolOrigin'), 'responseId');
    id = row.parentMessageId;
  }
  return id;
}
