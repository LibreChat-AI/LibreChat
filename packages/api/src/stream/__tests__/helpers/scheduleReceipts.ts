import { readScheduleMCPReceipts } from 'librechat-data-provider';
import type { IJobStoreV2 } from '~/stream/interfaces/IJobStore';

export const denial = {
  server: 'Files',
  status: 'mcp_reauth_required' as const,
  reason: 'consent_revoked' as const,
  recovery: 'authorize' as const,
  automaticReplay: false as const,
  detail: 'unattended_auth_required' as const,
};
export const encoded = `mcp_reauth_required: ${JSON.stringify([denial])}`;

/** Drives one store through the receipt writes both lanes must agree on; returns the stream it used. */
export async function verify(store: IJobStoreV2): Promise<string> {
  const stream = `receipt-${Date.now()}`;
  const created = await store.createJob(stream, 'owner', 'conversation', 'tenant');
  await store.updateJob(
    stream,
    { scheduleOutcome: 'error', scheduleOutcomeError: encoded },
    created.createdAt,
  );
  await store.updateJob(
    stream,
    { scheduleOutcome: 'success', scheduleOutcomeError: 'completed' },
    created.createdAt,
  );
  expect(readScheduleMCPReceipts((await store.getJob(stream))?.scheduleOutcomeError)).toEqual([
    denial,
  ]);
  await store.transitionStatus(stream, {
    from: 'running',
    to: 'requires_action',
    expectCreatedAt: created.createdAt,
    patch: { scheduleOutcome: 'interrupted', scheduleOutcomeError: 'Schedule deleted' },
  });
  expect((await store.getJob(stream))?.scheduleOutcome).toBe('error');
  expect(readScheduleMCPReceipts((await store.getJob(stream))?.scheduleOutcomeError)).toEqual([
    denial,
  ]);
  const other = {
    ...denial,
    server: 'Warehouse',
    status: 'mcp_permission_denied' as const,
    reason: 'tool_policy_denied' as const,
    recovery: 'restore_permission' as const,
  };
  await store.updateJob(
    stream,
    { scheduleOutcomeError: `mcp_permission_denied: ${JSON.stringify([other])}` },
    created.createdAt,
  );
  expect(readScheduleMCPReceipts((await store.getJob(stream))?.scheduleOutcomeError)).toEqual(
    expect.arrayContaining([denial, other]),
  );
  await store.transitionStatus(stream, {
    from: 'requires_action',
    to: 'error',
    expectCreatedAt: created.createdAt,
    clear: ['scheduleOutcome', 'scheduleOutcomeError'],
  });
  expect(readScheduleMCPReceipts((await store.getJob(stream))?.scheduleOutcomeError)).toEqual(
    expect.arrayContaining([denial, other]),
  );
  const policy = {
    server: 'Policy',
    agentId: 'child',
    status: 'mcp_permission_denied' as const,
    reason: 'tool_policy_denied' as const,
    recovery: 'configure' as const,
    automaticReplay: false as const,
  };
  const mixed = [denial, other, policy];
  await store.updateJob(
    stream,
    {
      scheduleMCPFailure: policy,
      scheduleOutcomeError: `mcp_permission_denied: ${JSON.stringify(mixed)}`,
    },
    created.createdAt,
  );
  await store.updateJob(
    stream,
    { scheduleMCPFailure: denial, scheduleOutcomeError: encoded },
    created.createdAt,
  );
  expect(readScheduleMCPReceipts((await store.getJob(stream))?.scheduleOutcomeError)).toEqual(
    expect.arrayContaining(mixed),
  );
  expect((await store.getJob(stream))?.scheduleMCPFailure).toEqual(policy);
  await store.updateJob(stream, { preserveForScheduleReconcile: true }, created.createdAt);
  await expect(store.createJob(stream, 'owner', 'conversation', 'tenant')).rejects.toMatchObject({
    name: 'JobPredecessorMismatchError',
  });
  expect((await store.getJob(stream))?.createdAt).toBe(created.createdAt);
  await store.updateJob(stream, { preserveForScheduleReconcile: false }, created.createdAt);
  await store.deleteJob(stream, created.createdAt);
  return stream;
}
