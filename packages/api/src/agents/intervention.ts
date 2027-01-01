import { createHash } from 'node:crypto';

export type Intervention = 'input' | 'output';

function field(value: unknown, key: string): unknown {
  return value != null && typeof value === 'object' ? Reflect.get(value, key) : undefined;
}

/** Inspect policy actions only. A trace can also contain unfiltered model text. */
function hasAction(value: unknown, action: string): boolean {
  if (value == null || typeof value !== 'object') return false;
  return (
    field(value, 'action') === action ||
    Object.values(value).some((item) => hasAction(item, action))
  );
}

/** ConverseStream puts the stop and trace in separate events. The SDK merges both at model end. */
export function bedrockIntervention(meta?: Record<string, unknown>): Intervention | undefined {
  const reason = field(meta?.messageStop, 'stopReason') ?? meta?.stopReason;
  if (reason !== 'guardrail_intervened') return;
  const guardrail = field(meta?.trace ?? field(meta?.metadata, 'trace'), 'guardrail');
  const input = field(guardrail, 'inputAssessment');
  const output = field(guardrail, 'outputAssessments');
  if (hasAction(input, 'BLOCKED')) return 'input';
  if (hasAction(output, 'BLOCKED')) return 'output';
  // Masked answers share the stop reason but are usable. Without a trace, the
  // direction is unknown, so do not replay either half of the exchange.
  if (hasAction(input, 'ANONYMIZED') || hasAction(output, 'ANONYMIZED')) return;
  return 'input';
}

interface Row {
  messageId?: string | null;
  parentMessageId?: string | null;
  isCreatedByUser?: boolean;
  text?: string | null;
  content?: unknown;
  providerBlock?: string;
}

function fingerprint(row: Row): string {
  // A part edit can change the prompt without replacing the row's plain text.
  const parts = Array.isArray(row.content)
    ? row.content.flatMap((part) => {
        const text = field(part, 'text');
        return typeof text === 'string' ? [text] : [];
      })
    : [];
  const extra = parts.length === 1 && parts[0] === row.text ? [] : parts;
  return createHash('sha256')
    .update(JSON.stringify([row.text, ...extra]))
    .digest('hex');
}

/** Save on the reply so parallel branches and regenerations have independent outcomes. */
export function providerBlockFields(
  sink?: { intervention?: Intervention },
  user?: Row | null,
): { providerBlock?: string } {
  if (!sink?.intervention) return {};
  return {
    providerBlock:
      sink.intervention === 'input' && typeof user?.text === 'string'
        ? fingerprint(user)
        : 'output',
  };
}

/** A save-only edit keeps the input id. Check the original text before omitting it. */
export function blockedInput(reply: Row, parent?: Row): boolean {
  return (
    reply.providerBlock != null &&
    reply.providerBlock !== 'output' &&
    parent?.isCreatedByUser === true &&
    parent.messageId === reply.parentMessageId &&
    typeof parent.text === 'string' &&
    fingerprint(parent) === reply.providerBlock
  );
}
