import type { RemoteAgentDeps, RemoteAgentServices } from './ports';
import type { RemoteAdmissionParams } from './admission';
import { AgentFileSharingError, AgentModelPolicyError } from '../errors';
import { admitRemoteAgentRun } from './admission';

const envelope: RemoteAdmissionParams['envelope'] = {
  version: 1,
  protocol: 'chat.completions',
  requestId: 'request-1',
  receivedAt: 1000,
  principal: { userId: 'user-1', tenantId: 'tenant-1' },
  payload: { model: 'agent-1', messages: [{ role: 'user', content: 'Hi' }] },
};
const agent = { id: 'agent-1', provider: 'openAI', model: 'gpt-4o' };

function createRun(
  overrides: {
    getConvo?: jest.Mock;
    getAgent?: jest.Mock;
    appConfig?: RemoteAgentServices['appConfig'];
  } = {},
) {
  const getAgent = overrides.getAgent ?? jest.fn(async () => agent);
  const getConvo = overrides.getConvo ?? jest.fn(async () => null);
  const facts: Partial<RemoteAgentServices> = {};
  const services = Object.defineProperties(
    {
      user: { id: 'user-1' },
      appConfig: overrides.appConfig ?? {},
      getEndpointModels: jest.fn(async () => ({ openAI: ['gpt-4o'] })),
      publish: jest.fn((given: object) => void Object.assign(facts, given)),
    },
    {
      resolvedConversation: { get: () => facts.resolvedConversation },
      chatProjectContext: { get: () => facts.chatProjectContext },
      hasResolvedConversation: { get: () => 'resolvedConversation' in facts },
    },
  ) as unknown as jest.Mocked<RemoteAgentServices>;
  const deps = {
    getAgent,
    db: {
      getConvo,
      getRoleByName: jest.fn(async () => null),
      getProjectFiles: jest.fn(async () => []),
      getChatProjectGrant: jest.fn(async () => null),
      readAdmittedConvoCodeEnvironmentDecision: jest.fn(async () => null),
    },
  } as unknown as RemoteAgentDeps;
  const admit = (continued?: RemoteAdmissionParams['continued']) =>
    admitRemoteAgentRun(
      { envelope, conversationId: 'conversation-1', continued, logPrefix: '[Test]' },
      services,
      deps,
    );
  return { admit, services, getAgent, getConvo };
}

describe('admitRemoteAgentRun', () => {
  it('reads no conversation when the caller continues none', async () => {
    const { admit, services, getConvo } = createRun();

    const admission = await admit();

    expect(getConvo).not.toHaveBeenCalled();
    expect(services.publish).toHaveBeenCalledWith({ turnStartedAt: 1000 });
    expect(admission).toMatchObject({
      ok: true,
      value: { agent, runtime: { turnStartedAt: 1000, requestBody: envelope.payload } },
    });
  });

  it.each([
    [true, { ok: false, error: { code: 'read_only', status: 409 } }],
    [false, { ok: true }],
  ])('refuses a subagent’s thread only when asked to: %s', async (rejectSubagentThread, result) => {
    const conversation = {
      conversationId: 'conversation-1',
      user: 'user-1',
      tenantId: 'tenant-1',
      subagentThread: { parentConversationId: 'parent' },
    };
    const { admit, services } = createRun({ getConvo: jest.fn(async () => conversation) });

    const admission = await admit({ conversationId: 'conversation-1', rejectSubagentThread });

    expect(admission).toMatchObject(result);
    expect(services.publish).toHaveBeenCalledTimes(admission.ok ? 3 : 0);
  });

  it('refuses a missing conversation although its agent lookup failed as well', async () => {
    const getAgent = jest.fn().mockRejectedValue(new Error('database down'));
    const { admit } = createRun({ getAgent });

    await expect(
      admit({ conversationId: 'conversation-1', rejectSubagentThread: true }),
    ).resolves.toMatchObject({ ok: false, error: { code: 'not_found', status: 404 } });
    await expect(admit()).rejects.toThrow('database down');
  });

  it('refuses an unknown agent, and a model its endpoint does not offer', async () => {
    const unknown = createRun({ getAgent: jest.fn(async () => null) });
    await expect(unknown.admit()).resolves.toEqual({
      ok: false,
      error: { code: 'agent_not_found' },
    });
    expect(unknown.services.publish).not.toHaveBeenCalled();

    const other = createRun({ getAgent: jest.fn(async () => ({ ...agent, model: 'other' })) });
    await expect(other.admit()).rejects.toBeInstanceOf(AgentModelPolicyError);
    expect(other.services.publish).not.toHaveBeenCalled();
  });

  it.each([
    ['refuses', true, ['subagents'], true],
    ['admits', false, ['subagents'], true],
    ['admits', true, [], true],
    ['admits', true, ['subagents'], false],
  ])(
    '%s a run with file sharing %s, capabilities %j and sharing subagents %s',
    async (verdict, enabled, capabilities, shareFiles) => {
      const sharing = { ...agent, subagents: { enabled: true, shareFiles } };
      const { admit, services } = createRun({
        getAgent: jest.fn(async () => sharing),
        appConfig: {
          endpoints: { agents: { capabilities, fileSharing: { enabled } } },
        } as unknown as RemoteAgentServices['appConfig'],
      });

      if (verdict === 'admits') {
        await expect(admit()).resolves.toMatchObject({ ok: true });
        return;
      }
      await expect(admit()).rejects.toBeInstanceOf(AgentFileSharingError);
      expect(services.publish).not.toHaveBeenCalled();
    },
  );
});
