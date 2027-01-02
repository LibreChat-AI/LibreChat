import { ContentTypes } from 'librechat-data-provider';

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

const CHAT_INPUT_ROLES = new Set(['system', 'developer', 'user', 'assistant', 'tool']);

type Row = {
  messageId: string;
  conversationId?: string | null;
  parentMessageId?: string | null;
  isCreatedByUser?: boolean;
  isUserSubmitted?: boolean;
  sender?: string | null;
  content?: unknown;
  metadata?: unknown;
  providerBlock?: string | null;
  contextAnchor?: unknown;
  summary?: string;
  summaryTokenCount?: number;
};

/** The caller-supplied role of a submitted API input row, if this row is one. */
function inputRole(row: Row): { role: string; fromResponse: boolean } | undefined {
  if (!row.isUserSubmitted) return undefined;
  const responseRole = field(row.metadata, 'responseInputRole');
  if (typeof responseRole === 'string') return { role: responseRole, fromResponse: true };
  if (typeof row.sender === 'string' && CHAT_INPUT_ROLES.has(row.sender))
    return { role: row.sender, fromResponse: false };
  return undefined;
}

/** Whether an assistant-role input row carries a tool call rather than a finished answer. */
function isToolInput(row: Row, fromResponse: boolean): boolean {
  if (fromResponse && field(field(row.metadata, 'responseClientToolOrigin'), 'responseId'))
    return true;
  if (!Array.isArray(row.content)) return false;
  return row.content.some(
    (part) =>
      field(part, 'type') === ContentTypes.TOOL_CALL &&
      (fromResponse || field(field(part, 'tool_call'), 'output') == null),
  );
}

/** Summary-only checkpoint of a skipped server reply, or undefined when it holds no summary. */
export function blockedSummary<T extends Row>(
  row: T,
  legacy = false,
):
  | {
      messageId: string;
      conversationId?: T['conversationId'];
      isCreatedByUser: false;
      text: '';
      content?: T['content'];
      contextAnchor?: T['contextAnchor'];
      summary?: string;
      summaryTokenCount?: number;
    }
  | undefined {
  if (row.isCreatedByUser || row.isUserSubmitted) return undefined;
  const content = Array.isArray(row.content)
    ? (row.content.filter((part) => field(part, 'type') === ContentTypes.SUMMARY) as T['content'])
    : undefined;
  const hasContent = Array.isArray(content) && content.length > 0;
  const hasLegacy = legacy && Boolean(row.summary);
  if (!hasContent && !hasLegacy) return undefined;
  return {
    messageId: row.messageId,
    ...(row.conversationId !== undefined && {
      conversationId: row.conversationId as T['conversationId'],
    }),
    isCreatedByUser: false,
    text: '',
    ...(hasContent && { content }),
    /** The turn context starts at the summary, so it stays with it. */
    ...(row.contextAnchor != null && { contextAnchor: row.contextAnchor }),
    ...(hasLegacy && { summary: row.summary, summaryTokenCount: row.summaryTokenCount }),
  };
}

/** Walk back past the inputs and prior caller-tool replies of a stopped turn,
 * stopping at any assistant-role input row that does not ask for a tool. */
export function beforeBlockedTurn<T extends Row>(
  reply: T,
  byId: ReadonlyMap<string | undefined, T>,
  skipped: Set<string>,
): { parent: string | null | undefined; rows: T[] } {
  const rows: T[] = [reply];
  let id = reply.parentMessageId;
  if (reply.providerBlock !== 'input') return { parent: id, rows };
  let call: unknown;
  while (id && !skipped.has(id)) {
    const row = byId.get(id);
    if (!row) break;
    const input = inputRole(row);
    const keepSkipping =
      call === id ||
      row.isCreatedByUser === true ||
      (input != null && (input.role !== 'assistant' || isToolInput(row, input.fromResponse)));
    if (!keepSkipping) break;
    skipped.add(id);
    rows.push(row);
    call = input?.fromResponse
      ? field(field(row.metadata, 'responseClientToolOrigin'), 'responseId')
      : undefined;
    id = row.parentMessageId;
  }
  return { parent: id, rows };
}
