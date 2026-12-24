export const destinationPolicyVersion = 1;

type Source = 'user_message' | 'assistant_reply' | 'tool_result' | 'system_metadata';
type Payload =
  | 'canonical_text'
  | 'approved_prefix'
  | 'safe_metadata'
  | 'owner_original'
  | 'masked_text';
type Proof = 'clean' | 'redacted' | 'prefix_checked' | 'allowlisted' | 'sealed';
type Scope = 'owner' | 'run' | 'tenant' | 'central';
type Retention = 'delivery_only' | 'attempt' | 'destination_policy' | 'source_lifetime';

interface Rule {
  readonly source: Source;
  readonly payload: Payload;
  readonly proof: Proof;
  readonly scope: Scope;
}

interface Destination {
  readonly retention: Retention;
  readonly rules: readonly Rule[];
}

const userText = {
  source: 'user_message',
  payload: 'canonical_text',
  proof: 'clean',
  scope: 'owner',
} as const;
const redactedText = { ...userText, proof: 'redacted' } as const;
const assistantText = { ...userText, source: 'assistant_reply' } as const;
const prefix = { ...assistantText, payload: 'approved_prefix', proof: 'prefix_checked' } as const;
const toolText = { ...userText, source: 'tool_result' } as const;
const metadata = {
  source: 'system_metadata',
  payload: 'safe_metadata',
  proof: 'allowlisted',
  scope: 'owner',
} as const;
const original = {
  source: 'user_message',
  payload: 'owner_original',
  proof: 'sealed',
  scope: 'owner',
} as const;

/**
 * A trace is an operator's copy of a run, not the conversation. Its content leaves only as text
 * the exporter's mask rewrote, and whatever the mask cannot read is replaced before export.
 */
const maskedTrace = (['user_message', 'assistant_reply', 'tool_result'] as const).flatMap(
  (source) =>
    (['tenant', 'central'] as const).map(
      (scope) => ({ source, payload: 'masked_text', proof: 'redacted', scope }) as const,
    ),
);

/** Closed release matrix. Redact only replaceable user text; never rewrite provider/tool protocols or routing identifiers. */
const destinations = {
  interactive_output: {
    retention: 'delivery_only',
    rules: [userText, redactedText, assistantText, prefix, toolText, metadata],
  },
  trace_export: {
    retention: 'destination_policy',
    rules: [{ ...metadata, scope: 'tenant' }, { ...metadata, scope: 'central' }, ...maskedTrace],
  },
  logs: {
    retention: 'destination_policy',
    rules: [
      { ...metadata, scope: 'tenant' },
      { ...metadata, scope: 'central' },
    ],
  },
  search_index: {
    retention: 'source_lifetime',
    rules: [userText, redactedText, assistantText, metadata],
  },
  tool_result: {
    retention: 'attempt',
    rules: [
      { ...toolText, scope: 'run' },
      { ...metadata, scope: 'run' },
    ],
  },
  persisted_message: {
    retention: 'source_lifetime',
    rules: [userText, redactedText, assistantText, prefix, toolText, metadata, original],
  },
} satisfies Record<string, Destination>;

export type ProtectionDestination = keyof typeof destinations;

interface Binding {
  /** Resolved by the write owner, never supplied by an untrusted producer. */
  readonly tenantId: string;
  /** Owner principal, run, tenant project, or explicitly authorized central route. */
  readonly scopeId: string;
  /** Exact candidate binding: retries and updated rows must use fresh evidence. */
  readonly writeId: string;
}

export interface DestinationWrite {
  readonly destination: ProtectionDestination;
  readonly scope: Scope;
  readonly binding: Binding;
  readonly source: Source;
  readonly payload: Payload;
}

export interface DestinationEvidence extends DestinationWrite {
  readonly version: number;
  readonly proof: Proof | 'audit_only' | 'unavailable';
}

export type DestinationDecision =
  | { readonly ok: true; readonly retention: Retention }
  | { readonly ok: false; readonly code: 'destination_blocked' };

const blocked: DestinationDecision = Object.freeze({ ok: false, code: 'destination_blocked' });

/**
 * Call before serialization/write, with freshly authorized scope and evidence for that exact projection.
 * Missing/disabled inspection, cancellation, and failed transformation must not create evidence.
 * `source_lifetime` cannot outlive the source deadline or deletion; originals are encrypted sidecars
 * bound to the owning message revision, never searchable or ordinary history. Approved prefixes
 * are display/replay only, including when persisted. `destination_policy` requires an existing
 * authorized TTL/delete policy; project/log diagnostics and index identity/deadline fields must
 * be explicitly allowlisted. Metadata excludes content, raw errors, credentials and originals.
 * The separate authenticated owner-original reveal is not an ordinary delivery path.
 * This does not admit generation. Unsupported headless producers still refuse required protection
 * before execution. This contract only decides writes in the protected path.
 */
export function decideDestinationWrite(
  write: DestinationWrite,
  evidence?: DestinationEvidence,
): DestinationDecision {
  const { destination, scope, binding } = write;
  if (
    evidence == null ||
    evidence.version !== destinationPolicyVersion ||
    evidence.destination !== destination ||
    evidence.scope !== scope ||
    evidence.source !== write.source ||
    evidence.payload !== write.payload ||
    !binding.tenantId ||
    !binding.scopeId ||
    !binding.writeId ||
    evidence.binding.tenantId !== binding.tenantId ||
    evidence.binding.scopeId !== binding.scopeId ||
    evidence.binding.writeId !== binding.writeId ||
    !Object.prototype.hasOwnProperty.call(destinations, destination)
  ) {
    return blocked;
  }
  const { rules, retention } = destinations[destination];
  return rules.some(
    (rule: Rule) =>
      rule.source === evidence.source &&
      rule.payload === evidence.payload &&
      rule.proof === evidence.proof &&
      rule.scope === scope,
  )
    ? { ok: true, retention }
    : blocked;
}
