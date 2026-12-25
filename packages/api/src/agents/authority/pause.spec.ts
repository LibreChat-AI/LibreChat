import { agentsEndpointSchema } from 'librechat-data-provider';
import { AGENT_QUEUED_TURN_SOURCE } from '~/agents/chat/origin';
import { resolveRunPause, startedUnasked } from './pause';
import { getA2ABinding } from '~/agents/a2a/context';
import { asTurn } from '~/agents/chat/turn.helper';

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

  describe('with a remote subagent, which may ask its user something', () => {
    const endpoint = agentsEndpointSchema.parse({
      sdkRuntimes: { booking: { a2a: { card: 'https://booking.example/card.json' } } },
    });
    const a2a = getA2ABinding({ sdk_runtime: { id: 'booking', protocolVersion: 1 } }, endpoint);
    const child = { id: 'remote', a2a };
    const parent = { id: 'local', subagentAgentConfigs: [child] };
    const quiet = { ...ask, canPause: false, usesCheckpointer: false };

    it('needs a place that can hold the question, and prunes what an earlier attempt left', async () => {
      const req = { ...asTurn({ scheduled: true }) } as never;
      await expect(resolveRunPause({ ...quiet, agents: [parent], req })).resolves.toEqual({
        capable: false,
        prunes: true,
        missing: 'shared_store',
      });
      await expect(
        resolveRunPause({ ...quiet, agents: [parent], sharedStore: true, req }),
      ).resolves.toEqual({ capable: true, prunes: true });
      await expect(resolveRunPause({ ...quiet, agents: [parent] })).resolves.toEqual({
        capable: true,
        prunes: true,
      });
    });

    it('changes nothing where questions are turned off, or without such a subagent', async () => {
      const req = { ...asTurn({ scheduled: true }) } as never;
      const none = { capable: true, prunes: false };
      await expect(
        resolveRunPause({ ...quiet, agents: [parent], askUserQuestionAdminDisabled: true, req }),
      ).resolves.toEqual(none);
      await expect(resolveRunPause({ ...quiet, agents: [{ id: 'local' }], req })).resolves.toEqual(
        none,
      );
    });
  });
});

describe('startedUnasked', () => {
  const user = { id: 'owner-1' };

  it('holds for a schedule, an event, and a request of nobody', () => {
    expect(startedUnasked({ user, ...asTurn({ scheduled: true }) } as never)).toBe(true);
    expect(startedUnasked(trigger({ type: 'subscription', id: 's' }))).toBe(true);
    expect(startedUnasked(trigger({ type: 'remote_api_key', id: 'k' }))).toBe(true);
    expect(startedUnasked({} as never)).toBe(true);
  });

  it('does not hold for a message, sent now or queued for later', () => {
    expect(startedUnasked({ user, body: {} } as never)).toBe(false);
    expect(
      startedUnasked({
        user,
        ...asTurn({
          triggered: true,
          body: { agentContinuationAdmission: { source: AGENT_QUEUED_TURN_SOURCE } },
        }),
      } as never),
    ).toBe(false);
  });
});
