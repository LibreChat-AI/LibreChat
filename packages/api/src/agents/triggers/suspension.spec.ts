import type { IAgentEventActorSnapshot } from '@librechat/data-schemas';
import { readCurrentAgentEventSuspension } from './suspension';

const input = {
  user: 'user-1',
  conversationId: 'conversation-1',
  projection: { version: 1 as const, suspensionId: 'suspension-1', attempt: 0 },
  actionId: 'action-1',
  jobCreatedAt: 1000,
};

const snapshot = (actionId: string) =>
  ({
    suspension: {
      status: 'pending',
      actionId,
      jobCreatedAt: 1000,
      suspension: { suspensionId: 'suspension-1', attempt: 0 },
    },
  }) as unknown as IAgentEventActorSnapshot;

describe('readCurrentAgentEventSuspension', () => {
  it('tells a failed read apart from a suspension that is no longer current', async () => {
    expect(
      await readCurrentAgentEventSuspension(input, async () => {
        throw new Error('database unavailable');
      }),
    ).toMatchObject({ ok: false, error: { code: 'EVENT_ACTOR_NOT_READY' } });
    expect(
      await readCurrentAgentEventSuspension(input, async () => snapshot('action-2')),
    ).toMatchObject({ ok: false, error: { code: 'EVENT_ACTOR_SUSPENSION_STALE' } });
    expect(
      await readCurrentAgentEventSuspension(input, async () => snapshot('action-1')),
    ).toMatchObject({ ok: true, value: { actionId: 'action-1' } });
  });
});
