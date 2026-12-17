import { ResourceType } from 'librechat-data-provider';
import type { RemoteAgentHelpers, RemoteAgentPorts, RemoteAgentWiring } from './express';
import type { RemoteAgentServices } from './ports';
import { PreflightError, endMCPLoad, noteMCPLoadFailure } from '~/agents/authority/readiness';
import { resolveToolRoleGrants } from '~/tools/rolePermissions';
import { ContentFilterError } from '~/middleware/contentFilter';
import { getUserFacingProviderError } from '../errors';
import { getMCPRequestContext } from '~/mcp/request';
import { createRemoteAgentPorts } from './express';
import { getRequestMemories } from '../memory';

type Http = Parameters<RemoteAgentPorts['chat']>[1];
type Envelope = Parameters<RemoteAgentPorts['chat']>[0];

const payload = { model: 'agent-1', messages: [{ role: 'user' as const, content: 'Hi' }] };
const principal = { userId: 'user-1' };
const envelope: Envelope = {
  version: 1,
  protocol: 'chat.completions',
  requestId: 'request-1',
  receivedAt: 1,
  principal,
  payload,
};

function createHttp(): Http {
  const response: Record<string, unknown> = {
    headersSent: false,
    destroyed: false,
    writableEnded: false,
    status: jest.fn(() => response),
    json: jest.fn(() => {
      if (response.headersSent) throw new Error('Cannot set headers after they are sent');
      response.headersSent = true;
      return response;
    }),
    write: jest.fn(() => true),
    end: jest.fn(),
    once: jest.fn(),
    off: jest.fn(),
    setHeader: jest.fn(),
    flushHeaders: jest.fn(),
  };
  const request = { body: {}, user: { id: 'user-1' }, config: {}, app: { locals: {} } };
  return { req: request, res: response } as unknown as Http;
}

/** Notes the request and response each of the app's functions is called with. */
function createPorts(helpers?: RemoteAgentHelpers) {
  const seen = new Map<string, { req?: unknown; res?: unknown }>();
  const positional = new Set(['open', 'getEndpointModels', 'getConfigServers']);
  const note = (name: string) =>
    jest.fn((first: { req?: unknown; res?: unknown }) => {
      seen.set(name, positional.has(name) ? { req: first } : first);
      return undefined;
    });
  const names = [
    'prepareGrant',
    'canCreateSkill',
    'getEndpointModels',
    'getConfigServers',
    'loadToolDefinitions',
    'loadTools',
    'enrichTools',
    'provisionFiles',
    'toolEnd',
    'streamToolEnd',
    'summarization',
  ];
  const getAgent = jest.fn(async (_filter: { id: string }): Promise<unknown> => null);
  const getAgentWithVersionCount = jest.fn(
    async (_filter: { id: string }): Promise<unknown> => null,
  );
  const getRoleByName = jest.fn(async () => null);
  const filterFilesByAgentAccess = jest.fn(async () => []);
  const wiring = {
    ...Object.fromEntries(names.map((name) => [name, note(name)])),
    keyRuns: { open: note('open') },
    balance: { admit: note('admit') },
    db: {
      getAgent,
      getAgentWithVersionCount,
      getRoleByName,
      getAgentApiKeyById: jest.fn(async () => null),
    },
    filterFilesByAgentAccess,
    getSkillToolDeps: () => ({}),
  } as unknown as RemoteAgentWiring;
  return {
    seen,
    getAgent,
    getAgentWithVersionCount,
    getRoleByName,
    filterFilesByAgentAccess,
    names: [...names, 'open', 'admit'],
    ports: createRemoteAgentPorts(wiring, helpers),
  };
}

/** Parameters are not read here, only the request added to them. */
const any = {} as never;

const useServices = (services: RemoteAgentServices) => {
  services.openRecord(any);
  void services.balance.admit(any);
  void services.prepareGrant(any);
  void services.canCreateSkill();
  void services.getEndpointModels('openAI');
  void services.getConfigServers();
  void services.loadToolDefinitions(any);
  void services.loadTools(any);
  services.enrichTools(any);
  services.provisionFiles(any);
};

describe('createRemoteAgentPorts', () => {
  it('gives every function of the app the request and response the route received', () => {
    const { seen, names, ports } = createPorts();
    const http = createHttp();
    const chat = ports.chat(envelope, http);
    const { output } = ports.responses({ ...envelope, protocol: 'responses' } as never, http);

    useServices(chat.services);
    chat.output.summarization(true);
    output.toolEnd(any);
    output.streamToolEnd(any);

    expect([...seen.keys()].sort()).toEqual([...names].sort());
    for (const { req, res } of seen.values()) {
      if (req !== undefined) expect(req).toBe(http.req);
      if (res !== undefined) expect(res).toBe(http.res);
    }
    for (const name of ['admit', 'prepareGrant', 'loadToolDefinitions', 'loadTools', 'toolEnd'])
      expect(seen.get(name)).toEqual({ req: http.req, res: http.res });
  });

  it.each([
    ['the request was authenticated for', 'tenant-1', 'tenant-2', 'tenant-1'],
    ['of the user, when the request names none', undefined, 'tenant-2', 'tenant-2'],
    ['of neither, when there is none', undefined, undefined, undefined],
  ])('states the tenant %s', (_name, tenantId, own, expected) => {
    const { ports } = createPorts();
    const http = createHttp();
    Object.assign(http.req, { tenantId });
    Object.assign(http.req.user, { tenantId: own });
    expect(ports.chat(envelope, http).services.tenantId).toBe(expected);
  });

  it('reads an agent’s files under the remote agent permission', async () => {
    const { ports, filterFilesByAgentAccess } = createPorts();
    const params = { files: [], userId: 'user-1', agentId: 'agent-1' };
    await ports.deps.initializerDb.filterFilesByAgentAccess?.(params);
    expect(filterFilesByAgentAccess).toHaveBeenCalledWith({
      ...params,
      resourceType: ResourceType.REMOTE_AGENT,
    });
  });

  it('gives the helpers of this package the same request', async () => {
    const given: unknown[] = [];
    const note = jest.fn((params: { req?: unknown }) => {
      given.push(params.req);
    });
    const helpers = {
      isGranted: (req: unknown) => note({ req }),
      resolveToolRoleGrants: note,
      discoverRemoteRunAgents: note,
      buildAgentScopedContext: note,
      buildInlineMemoryContext: note,
      primeInvokedSkillsForProfiles: note,
    } as unknown as RemoteAgentHelpers;
    const http = createHttp();
    const { services } = createPorts(helpers).ports.chat(envelope, http);

    services.isGranted();
    void services.resolveToolRoleGrants();
    void services.discover(any, any);
    void services.buildScopedContext(any);
    void services.buildMemory(any);
    void services.primeSkills(any);
    given.push(services.files(any).req, services.turn);
    await services.applyContext(async (params) => note(params), any);

    expect(given).toHaveLength(9);
    for (const req of given) expect(req).toBe(http.req);
  });

  it('shares role grants and memories with every reader of the request', async () => {
    const http = createHttp();
    Object.assign(http.req.user, { role: 'USER' });
    const { ports, getRoleByName } = createPorts();
    const { services } = ports.chat(envelope, http);
    const getFormattedMemories = jest.fn(async () => ({
      withKeys: 'likes blue',
      withoutKeys: 'likes blue',
      totalTokens: 2,
      memoryTokenMap: {},
    }));

    const grants = await services.resolveToolRoleGrants();
    const reads = getRoleByName.mock.calls.length;
    expect(reads).toBeGreaterThan(0);
    await expect(resolveToolRoleGrants({ req: http.req, getRoleByName })).resolves.toBe(grants);
    expect(getRoleByName).toHaveBeenCalledTimes(reads);

    const memory = await services.buildMemory({
      agent: { id: 'agent-1', memoryToolsRegistered: true },
      userId: 'user-1',
      memoryAvailable: true,
      getFormattedMemories,
    });
    expect(memory).toContain('likes blue');
    await getRequestMemories({ req: http.req, userId: 'user-1', getFormattedMemories });
    expect(getFormattedMemories).toHaveBeenCalledTimes(1);
  });

  it('refuses a strict run by what the request’s own MCP context recorded', async () => {
    const http = createHttp();
    Object.assign(http.req, {
      config: { endpoints: { agents: { remoteApi: { mcpStrict: true } } } },
    });
    const { services } = createPorts().ports.chat(envelope, http);
    const context = getMCPRequestContext(http.req, undefined, { cleanupOnResponse: false });

    await expect(services.resolveMCPStrict()).resolves.toBe(true);
    expect(services.checkMCPLoad()).toBeUndefined();

    noteMCPLoadFailure(context, 'warehouse', { reason: 'oauth_required' });
    endMCPLoad(context, 'agent-1', [{ server: 'warehouse', listed: false }]);
    expect(() => services.checkMCPLoad()).toThrow(PreflightError);
  });

  it('lets the request-backed helpers read the validated payload', () => {
    const http = createHttp();
    createPorts().ports.chat(envelope, http);
    expect(http.req.body).toBe(payload);
  });

  it('tells a conversation that was looked up and not found from one never looked up', () => {
    const http = createHttp();
    const { services } = createPorts().ports.chat(envelope, http);
    expect(services.hasResolvedConversation).toBe(false);

    services.publish({ turnStartedAt: 5 });
    expect(http.req.turnStartedAt).toBe(5);
    expect(services.hasResolvedConversation).toBe(false);

    services.publish({ resolvedConversation: undefined });
    expect(services.resolvedConversation).toBeUndefined();
    expect(services.hasResolvedConversation).toBe(true);

    const conversation = { conversationId: 'conversation-1' };
    services.publish({ resolvedConversation: conversation });
    expect(services.resolvedConversation).toBe(conversation);
    expect(http.req.resolvedConversation).toBe(conversation);
  });

  it('offers only lookups that hide a taken-down Marketplace copy', async () => {
    const { ports, getAgent, getAgentWithVersionCount } = createPorts();
    const agent = { id: 'agent-1', marketplace: { disabled: false } };
    const copy = { id: 'agent-1', marketplace: { disabled: true } };

    const { db, initializerDb, ...rest } = ports.deps;
    const offered: unknown[] = [db, initializerDb, rest].flatMap((group) => Object.values(group));
    expect(offered).not.toContain(getAgent);
    expect(offered).not.toContain(getAgentWithVersionCount);
    for (const [lookup, load] of [
      [getAgent, ports.deps.getAgent],
      [getAgentWithVersionCount, ports.deps.getVersionedAgent],
    ] as const) {
      lookup.mockResolvedValueOnce(agent).mockResolvedValueOnce(copy);
      await expect(load({ id: 'agent-1' })).resolves.toBe(agent);
      await expect(load({ id: 'agent-1' })).resolves.toBeNull();
    }
  });

  it.each(['chat', 'responses'] as const)(
    'throws when a %s refusal comes after the answer was sent',
    (protocol) => {
      const http = createHttp();
      const { ports } = createPorts();
      const { output } =
        protocol === 'chat'
          ? ports.chat(envelope, http)
          : ports.responses({ ...envelope, protocol } as never, http);
      http.res.status(202).json({ status: 'in_progress' });

      expect(() => output.error(404, 'Agent not found: agent-1')).toThrow('headers');
    },
  );

  it('reports a closed connection until the answer has ended', () => {
    const http = createHttp();
    const { connection } = createPorts().ports.chat(envelope, http).output;
    const listener = jest.fn();
    const stop = connection.onClose(listener);
    const [event, close] = jest.mocked(http.res.once).mock.calls[0];

    expect(event).toBe('close');
    close();
    expect(listener).toHaveBeenCalledTimes(1);
    Object.assign(http.res, { destroyed: true });
    expect(connection.isClosed()).toBe(true);

    Object.assign(http.res, { writableEnded: true });
    close();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(connection.isClosed()).toBe(false);
    stop();
    expect(http.res.off).toHaveBeenCalledWith('close', close);
  });

  describe('a Responses run that fails in its open stream', () => {
    const responses: Parameters<RemoteAgentPorts['responses']>[0] = {
      ...envelope,
      protocol: 'responses',
      payload: { model: 'agent-1', input: 'Hi' },
    };
    const answer = (error: unknown, config = {}) => {
      const http = createHttp();
      Object.assign(http.res, { headersSent: true });
      Object.assign(http.req, { config });
      const fail = jest.fn();
      createPorts().ports.responses(responses, http).output.executionError(error, fail);
      expect(http.res.json).not.toHaveBeenCalled();
      expect(fail).toHaveBeenCalledTimes(1);
      return fail.mock.calls[0][0];
    };

    it('names the content policy that stopped it, without the text', () => {
      const error = new ContentFilterError({
        detectorId: 'pii',
        ruleId: 'rule',
        label: 'secret',
        source: 'message',
        field: 'text',
        provenance: 'user',
        fragmentId: 'fragment',
        fragmentPath: '/text',
      });
      expect(answer(error)).toEqual({
        type: 'invalid_request',
        message: error.body.message,
        code: error.body.error,
      });
    });

    it('withholds what the provider said where content is protected', () => {
      const error = Object.assign(new Error('Cannot read jane@example.test'), { code: 'private' });
      const told = answer(error, {
        messageFilter: { pii: { enabled: true, patterns: ['email'] } },
      });
      expect(told).toEqual({
        type: 'server_error',
        message: getUserFacingProviderError(error, true),
        code: undefined,
      });
      expect(JSON.stringify(told)).not.toContain('jane');
    });
  });
});
