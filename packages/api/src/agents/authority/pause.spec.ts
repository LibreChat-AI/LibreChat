import { asTurn } from '~/agents/chat/turn.helper';
import { resolveRunPause } from './pause';

const ask = { canPause: true, sharedStore: false, getCheckpointer: async () => ({}) };

function trigger(source: Record<string, unknown>) {
  return {
    user: { id: 'owner-1' },
    ...asTurn({ triggered: true }),
    body: {
      agent_id: 'agent_1',
      clientRequestId: 'delivery-1',
      agentTrigger: {
        version: 1,
        event: { id: 'event-1', type: 'github.check_suite.completed', occurredAt: 1, source },
      },
    },
  } as never;
}

describe('resolveRunPause', () => {
  it("asks a subscription's run as a schedule's: it pauses only where a pause can be held", async () => {
    const req = trigger({ type: 'subscription', id: 's' });
    await expect(resolveRunPause({ ...ask, sharedStore: true, req })).resolves.toEqual({
      capable: true,
      prunes: true,
    });
    await expect(resolveRunPause({ ...ask, req })).resolves.toEqual({
      capable: false,
      prunes: true,
      missing: 'shared_store',
    });
  });

  it("asks a schedule's run as before", async () => {
    await expect(
      resolveRunPause({ ...ask, req: { ...asTurn({ scheduled: true }) } as never }),
    ).resolves.toEqual({ capable: false, prunes: true, missing: 'shared_store' });
  });

  it("lets any other run pause, an API key's event included", async () => {
    await expect(resolveRunPause({ ...ask, req: undefined })).resolves.toEqual({
      capable: true,
      prunes: true,
    });
    await expect(
      resolveRunPause({ ...ask, req: trigger({ type: 'remote_api_key', id: 'k' }) }),
    ).resolves.toEqual({ capable: true, prunes: true });
  });
});
