import type { DestinationEvidence, DestinationWrite } from './protectionPolicy';
import { decideDestinationWrite, destinationPolicyVersion } from './protectionPolicy';

const binding = { tenantId: 'tenant-a', scopeId: 'owner-a', writeId: 'first-write' };
const write: DestinationWrite = {
  destination: 'interactive_output',
  scope: 'owner',
  binding,
  source: 'user_message',
  payload: 'canonical_text',
};
const evidence: DestinationEvidence = {
  ...write,
  version: destinationPolicyVersion,
  proof: 'clean',
};
const blocked = { ok: false, code: 'destination_blocked' };

it.each([
  ['interactive_output', 'owner', 'assistant_reply', 'canonical_text', 'clean', 'delivery_only'],
  [
    'trace_export',
    'tenant',
    'system_metadata',
    'safe_metadata',
    'allowlisted',
    'destination_policy',
  ],
  [
    'trace_export',
    'central',
    'system_metadata',
    'safe_metadata',
    'allowlisted',
    'destination_policy',
  ],
  ['trace_export', 'tenant', 'user_message', 'masked_text', 'redacted', 'destination_policy'],
  ['trace_export', 'tenant', 'assistant_reply', 'masked_text', 'redacted', 'destination_policy'],
  ['trace_export', 'tenant', 'tool_result', 'masked_text', 'redacted', 'destination_policy'],
  ['trace_export', 'central', 'user_message', 'masked_text', 'redacted', 'destination_policy'],
  ['trace_export', 'central', 'assistant_reply', 'masked_text', 'redacted', 'destination_policy'],
  ['trace_export', 'central', 'tool_result', 'masked_text', 'redacted', 'destination_policy'],
  ['logs', 'central', 'system_metadata', 'safe_metadata', 'allowlisted', 'destination_policy'],
  ['search_index', 'owner', 'user_message', 'canonical_text', 'redacted', 'source_lifetime'],
  ['tool_result', 'run', 'tool_result', 'canonical_text', 'clean', 'attempt'],
  ['persisted_message', 'owner', 'user_message', 'owner_original', 'sealed', 'source_lifetime'],
  [
    'persisted_message',
    'owner',
    'assistant_reply',
    'approved_prefix',
    'prefix_checked',
    'source_lifetime',
  ],
] as const)(
  'allows %s / %s / %s / %s with %s evidence',
  (destination, scope, source, payload, proof, retention) => {
    const target = { ...write, destination, scope, source, payload };
    const candidate = { ...evidence, ...target, source, payload, proof };
    expect(decideDestinationWrite(target, candidate)).toEqual({ ok: true, retention });
    expect(decideDestinationWrite(target)).toEqual(blocked);
    expect(decideDestinationWrite(target, { ...candidate, proof: 'audit_only' })).toEqual(blocked);
    expect(decideDestinationWrite(target, { ...candidate, proof: 'unavailable' })).toEqual(blocked);
    expect(decideDestinationWrite(target, { ...candidate, version: 0 })).toEqual(blocked);
    for (const key of ['tenantId', 'scopeId', 'writeId'] as const) {
      const fresh = { ...binding, [key]: 'different' };
      expect(decideDestinationWrite({ ...target, binding: fresh }, candidate)).toEqual(blocked);
      expect(
        decideDestinationWrite(target, { ...candidate, binding: { ...binding, [key]: '' } }),
      ).toEqual(blocked);
    }
    const retry = { ...target, binding: { ...binding, writeId: 'retry' } };
    expect(decideDestinationWrite(retry, candidate)).toEqual(blocked);
    expect(decideDestinationWrite(retry, { ...candidate, ...retry })).toEqual({
      ok: true,
      retention,
    });
  },
);

it.each([
  ['interactive_output', 'owner', 'user_message', 'owner_original', 'sealed'],
  ['persisted_message', 'owner', 'assistant_reply', 'owner_original', 'sealed'],
  ['search_index', 'owner', 'assistant_reply', 'approved_prefix', 'prefix_checked'],
  ['search_index', 'owner', 'user_message', 'owner_original', 'sealed'],
  ['trace_export', 'tenant', 'assistant_reply', 'canonical_text', 'clean'],
  ['trace_export', 'central', 'user_message', 'canonical_text', 'redacted'],
  ['trace_export', 'central', 'user_message', 'masked_text', 'clean'],
  ['trace_export', 'tenant', 'tool_result', 'masked_text', 'allowlisted'],
  ['trace_export', 'owner', 'user_message', 'masked_text', 'redacted'],
  ['trace_export', 'central', 'system_metadata', 'masked_text', 'redacted'],
  ['logs', 'central', 'user_message', 'masked_text', 'redacted'],
  ['search_index', 'owner', 'user_message', 'masked_text', 'redacted'],
  ['persisted_message', 'owner', 'assistant_reply', 'masked_text', 'redacted'],
  ['logs', 'central', 'user_message', 'canonical_text', 'redacted'],
  ['tool_result', 'run', 'tool_result', 'canonical_text', 'redacted'],
  ['interactive_output', 'owner', 'assistant_reply', 'canonical_text', 'redacted'],
] as const)(
  'blocks %s / %s / %s / %s even with %s evidence',
  (destination, scope, source, payload, proof) => {
    const target = { ...write, destination, scope, source, payload };
    expect(
      decideDestinationWrite(target, { ...evidence, ...target, source, payload, proof }),
    ).toEqual(blocked);
  },
);

it('does not reuse a destination or tenant trace admission elsewhere', () => {
  expect(decideDestinationWrite({ ...write, destination: 'persisted_message' }, evidence)).toEqual(
    blocked,
  );
  const tenant = {
    ...write,
    destination: 'trace_export',
    scope: 'tenant',
    source: 'system_metadata',
    payload: 'safe_metadata',
  } as const;
  const proof = { ...evidence, ...tenant, proof: 'allowlisted' } as const;
  expect(decideDestinationWrite({ ...tenant, scope: 'central' }, proof)).toEqual(blocked);
});

it('cannot authorize content with proof for metadata or another source', () => {
  expect(decideDestinationWrite({ ...write, source: 'assistant_reply' }, evidence)).toEqual(
    blocked,
  );
  expect(decideDestinationWrite({ ...write, payload: 'owner_original' }, evidence)).toEqual(
    blocked,
  );
});
