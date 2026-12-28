import {
  Tools,
  SkillsScope,
  AuthTypeEnum,
  PermissionTypes,
  AgentCapabilities,
  defaultAgentCapabilities,
} from 'librechat-data-provider';
import type { AgentGraphNode, AppConfig, ChannelRunRecord, IUser } from '@librechat/data-schemas';
import type { OwnAccessDependencies } from './ownAccess';
import type { ParsedServerConfig } from '~/mcp/types';
import { digestServerTarget } from '~/agents/credentials/server';
import { encryptCredential } from '~/crypto/credentials';
import { requireOwnAccess } from '~/agents/ownAccess';
import { createOwnAccessCheck } from './ownAccess';

/** The package reads its key while it loads, so a made-up one has to be there before. */
jest.mock('@librechat/data-schemas', () => {
  process.env.CREDS_KEY ??= 'a'.repeat(64);
  process.env.CREDS_IV ??= 'b'.repeat(32);
  return jest.requireActual('@librechat/data-schemas');
});

const run = { agentId: 'main', principal: { userId: 'user' } } as ChannelRunRecord;
const server = (config: object) =>
  ({
    type: 'streamable-http',
    url: 'https://mcp.example.com',
    requiresOAuth: false,
    ...config,
  }) as ParsedServerConfig;
const code = (settings: object) => ({
  tools: [Tools.execute_code],
  stateful_code_sessions: true,
  stateful_code_environment: 'conversation' as const,
  ...settings,
});

interface World {
  agent?: Partial<AgentGraphNode>;
  others?: Array<Partial<AgentGraphNode>>;
  servers?: Record<string, ParsedServerConfig>;
  oauthAction?: boolean;
  /** Keys the person saved. */
  saved?: string[];
  /** Stored servers the person has together with others. */
  shared?: string[];
  capabilities?: string[];
  /** The spaces the admin allows; all of them when not set. */
  allowedEnvironments?: string[];
  webSearch?: object;
  exhibits?: object;
  /** What the role of the person may not use. */
  denied?: PermissionTypes;
}
/** Takes the operator's key first and asks before it hands out a saved one, as the app does. */
const loadAuthValues =
  (saved: string[]): OwnAccessDependencies['loadAuthValues'] =>
  async ({ authFields, optional }) => {
    const values: Record<string, string> = {};
    for (const field of authFields) {
      const names = field.split('||');
      const found =
        names.find((name) => ![undefined, '', 'user_provided'].includes(process.env[name])) ??
        names.find((name) => saved.includes(name));
      if (found && [undefined, '', 'user_provided'].includes(process.env[found])) {
        await requireOwnAccess();
      }
      if (found) values[found] = process.env[found] ?? 'saved';
      else if (!optional?.has(field)) {
        throw Object.assign(new Error(`No ${field}`), { code: 'PLUGIN_AUTH_NOT_FOUND' });
      }
    }
    return values;
  };
function check(
  world: World,
  overrides: Partial<OwnAccessDependencies> = {},
  conversationId?: string,
) {
  const nodes = [{ id: 'main', ...world.agent }, ...(world.others ?? [])].map(
    (node) => ({ provider: 'openAI', model: 'model', tools: [], ...node }) as AgentGraphNode,
  );
  const config = {
    endpoints: {
      agents: {
        capabilities: world.capabilities ?? [
          ...defaultAgentCapabilities,
          AgentCapabilities.stateful_code_sessions,
          AgentCapabilities.agent_builder,
          AgentCapabilities.artifact_tools,
          AgentCapabilities.secrets,
        ],
        statefulCodeSessions: {
          allowedEnvironments: world.allowedEnvironments,
          environments: [
            { id: 'shared', owner: 'deployment', default: true },
            { id: 'laptop', owner: 'principal' },
            { id: 'workstation', owner: 'deployment', type: 'attached' },
          ],
        },
      },
    },
    webSearch: world.webSearch,
    exhibits: world.exhibits,
  } as unknown as AppConfig;
  return createOwnAccessCheck({
    getUser: async () => ({ role: 'USER' }) as IUser,
    getConfig: async () => config,
    getServers: async () => world.servers ?? {},
    getModelsConfig: async () => ({ openAI: ['model'] }),
    getActions: async () =>
      world.oauthAction ? [{ metadata: { auth: { type: AuthTypeEnum.OAuth } } } as never] : [],
    getRoleByName: async () =>
      ({
        permissions: Object.fromEntries(
          Object.values(PermissionTypes).map((type) => [type, { USE: type !== world.denied }]),
        ),
      }) as never,
    getToolFields: (tool) =>
      ({ open_weather: ['WEATHER_KEY||WEATHER_KEY_OLD'], image_gen_oai: ['IMAGE_KEY'] })[tool] ??
      [],
    loadAuthValues: loadAuthValues(world.saved ?? []),
    findToolSecrets: async () => [],
    findAccessibleResources: async () => world.shared ?? [],
    getAgentGraphNodes: async (ids) => nodes.filter(({ id }) => ids.includes(id)),
    resolveAgentGraphAccess: async () => ({ unrestricted: true }) as never,
    ...overrides,
  })(run, conversationId);
}
const mail = (name = 'send_mcp_mail') => ({ tools: [name] });
const search = {
  searchProvider: 'serper',
  scraperProvider: 'firecrawl',
  rerankerType: 'none',
  serperApiKey: '${SEARCH_KEY}',
  firecrawlApiKey: '${SCRAPER_KEY}',
};

describe('whether a run uses the access of its person', () => {
  afterEach(() => {
    delete process.env.WEATHER_KEY;
    delete process.env.SEARCH_KEY;
    delete process.env.SCRAPER_KEY;
  });

  it.each<[string, World]>([
    [
      'a server they sign in to',
      { agent: mail(), servers: { mail: server({ requiresOAuth: true }) } },
    ],
    [
      'a server whose sign-in is not known yet',
      { agent: mail(), servers: { mail: server({ requiresOAuth: undefined }) } },
    ],
    [
      'a server with a value they type in',
      { agent: mail(), servers: { mail: server({ customUserVars: { KEY: { title: 'Key' } } }) } },
    ],
    [
      'a server that is told who asks',
      {
        agent: mail(),
        servers: {
          mail: server({ headers: { 'X-User': '{{LIBRECHAT_USER_EMAIL}}' } }),
        },
      },
    ],
    [
      'a server only they have',
      { agent: mail(), servers: { mail: server({ source: 'user', dbId: 'stored' }) } },
    ],
    ['a server that cannot be found', { agent: mail() }],
    [
      'every tool of a server they sign in to',
      { agent: mail('sys__all__sys_mcp_mail'), servers: { mail: server({ requiresOAuth: true }) } },
    ],
    ['an action they sign in to', { agent: { tools: ['send_action_mail'] }, oauthAction: true }],
    [
      'a tool with a key they saved',
      { agent: { tools: ['open_weather'] }, saved: ['WEATHER_KEY_OLD'] },
    ],
    [
      'a tool of a toolkit with a key they saved',
      { agent: { tools: ['image_edit_oai'] }, saved: ['IMAGE_KEY'] },
    ],
    [
      'web search with a key they saved',
      { agent: { tools: [Tools.web_search] }, webSearch: search, saved: ['SEARCH_KEY'] },
    ],
    ['a tool that reads their agents', { agent: { tools: ['agent_builder'] } }],
    [
      'a tool that reads what they made elsewhere',
      {
        agent: { tools: ['artifact_tools'] },
        exhibits: { enabled: true, origin: { url: 'https://artifacts.example.com' } },
      },
    ],
    ['a tool nobody decided about', { agent: { tools: ['brand_new_tool'] } }],
    ['a computer they connected', { agent: code({ code_environment_id: 'laptop' }) }],
    [
      'a code workspace that outlasts the chat, where the admin allows none per conversation',
      {
        agent: code({ stateful_code_environment: 'user' }),
        allowedEnvironments: ['user', 'agent-user'],
      },
    ],
    [
      'an agent saved with conversation when the admin disallows conversation',
      {
        agent: code({ stateful_code_environment: 'conversation' }),
        allowedEnvironments: ['user'],
      },
    ],
    [
      'an attached operator computer whose checkout isolation is not confirmed',
      {
        agent: code({
          stateful_code_environment: 'conversation',
          code_environment_id: 'workstation',
        }),
      },
    ],
    [
      'a code workspace that outlasts the chat on an attached computer',
      {
        agent: code({ stateful_code_environment: 'user', code_environment_id: 'workstation' }),
      },
    ],
    [
      'a code workspace of the thread next to a server they sign in to',
      {
        agent: code({ tools: [Tools.execute_code, 'send_mcp_mail'] }),
        servers: { mail: server({ requiresOAuth: true }) },
      },
    ],
    [
      'an agent it hands over to',
      {
        agent: { edges: [{ from: 'main', to: 'second', edgeType: 'handoff' }] },
        others: [{ id: 'second', ...mail() }],
        servers: { mail: server({ requiresOAuth: true }) },
      },
    ],
    [
      'an agent it starts',
      {
        agent: { subagents: { enabled: true, agent_ids: ['second'] } },
        others: [{ id: 'second', ...mail() }],
        servers: { mail: server({ requiresOAuth: true }) },
      },
    ],
  ])('says yes for %s', async (_name, world) => {
    await expect(check(world)).resolves.toBe(true);
  });

  it.each<[string, World]>([
    ['an agent without tools', {}],
    ['a server of the operator', { agent: mail(), servers: { mail: server({}) } }],
    [
      'a server that is told which chat asks',
      {
        agent: mail(),
        servers: { mail: server({ headers: { 'X-Chat': '{{LIBRECHAT_BODY_CONVERSATIONID}}' } }) },
      },
    ],
    [
      'a server whose address names the chat',
      {
        agent: mail(),
        servers: {
          mail: server({
            url: 'https://mcp.example.com/{{LIBRECHAT_BODY_CONVERSATIONID}}',
            requiresOAuth: undefined,
          }),
        },
      },
    ],
    [
      'a stored server they have together with others',
      {
        agent: mail(),
        servers: { mail: server({ source: 'user', dbId: 'stored' }) },
        shared: ['stored'],
      },
    ],
    [
      'a stored server that only the agent was given',
      {
        agent: mail(),
        servers: { mail: server({ source: 'user', dbId: 'stored', consumeOnly: true }) },
      },
    ],
    [
      'a tool that is switched off for everyone',
      { agent: { tools: ['agent_builder'] }, capabilities: [] },
    ],
    [
      'web search that the role of the person lacks',
      {
        agent: { tools: [Tools.web_search] },
        webSearch: search,
        saved: ['SEARCH_KEY'],
        denied: PermissionTypes.WEB_SEARCH,
      },
    ],
    [
      'every tool of a server of the operator',
      { agent: mail('sys__all__sys_mcp_mail'), servers: { mail: server({}) } },
    ],
    ['an action without a sign-in', { agent: { tools: ['send_action_mail'] } }],
    ['a tool nobody saved a key for', { agent: { tools: ['open_weather'] }, saved: ['OTHER'] }],
    ['a saved key of a tool the agent lacks', { saved: ['WEATHER_KEY'] }],
    [
      'a lasting workspace while the operator has them off',
      { agent: code({ stateful_code_environment: 'user' }), capabilities: [] },
    ],
  ])('says no for %s', async (_name, world) => {
    await expect(check(world)).resolves.toBe(false);
  });

  it.each<[string, World]>([
    ['is set to one workspace per person', { agent: code({ stateful_code_environment: 'user' }) }],
    ['is set to one per conversation', { agent: code({}) }],
    [
      'hands over to one with a lasting workspace',
      {
        agent: { edges: [{ from: 'main', to: 'second', edgeType: 'handoff' }] },
        others: [{ id: 'second', ...code({ stateful_code_environment: 'agent-user' }) }],
      },
    ],
  ])('gives the thread a workspace of its own when the agent %s', async (_name, world) => {
    await expect(check(world)).resolves.toBe('thread');
  });

  it('prefers the key of the operator over a saved one, as the tool does', async () => {
    const world = { agent: { tools: ['open_weather'] }, saved: ['WEATHER_KEY'] };
    process.env.WEATHER_KEY = 'operator';
    await expect(check(world)).resolves.toBe(false);
    process.env.WEATHER_KEY = 'user_provided';
    await expect(check(world)).resolves.toBe(true);
  });

  it('says no for web search on the keys of the operator, whatever else the person saved', async () => {
    process.env.SEARCH_KEY = 'operator';
    process.env.SCRAPER_KEY = 'operator';
    const world = { agent: { tools: [Tools.web_search] }, webSearch: search };
    await expect(check({ ...world, saved: ['SEARCH_KEY', 'OTHER'] })).resolves.toBe(false);
  });

  it('says yes for a selected skill that only the person has, and no where others have it too', async () => {
    const findAccessibleResources = (async ({ shared }: { shared?: true }) =>
      shared ? ['team'] : ['mine', 'team']) as OwnAccessDependencies['findAccessibleResources'];
    /** A saved agent, as only the selection of one turns a skill on. */
    const picks = (skill: string) =>
      check(
        {
          agent: { subagents: { enabled: true, agent_ids: ['agent_writer'] } },
          others: [
            {
              id: 'agent_writer',
              skills: [skill],
              skills_enabled: true,
              skills_scope: SkillsScope.selected,
            },
          ],
        },
        { findAccessibleResources },
      );
    await expect(picks('mine')).resolves.toBe(true);
    await expect(picks('team')).resolves.toBe(false);
  });

  it('says yes when the agents reach further than it can follow, and fails when a lookup fails', async () => {
    const chain = Array.from({ length: 30 }, (_, index) => ({
      id: index === 0 ? 'main' : `agent-${index}`,
      subagents: { enabled: true, agent_ids: [`agent-${index + 1}`] },
    }));
    const [agent, ...others] = chain;
    await expect(check({ agent, others })).resolves.toBe(true);
    const down = async () => {
      throw new Error('database down');
    };
    await expect(check({}, { getAgentGraphNodes: down })).rejects.toThrow('database down');
    const keyed = { agent: { tools: ['open_weather'] } };
    await expect(check(keyed, { loadAuthValues: down })).rejects.toThrow('database down');
    const stored = {
      agent: mail(),
      servers: { mail: server({ source: 'user', dbId: 'stored' }) },
    };
    await expect(check(stored, { findAccessibleResources: down })).rejects.toThrow('database down');
  });

  it('checks fresh worker isolation for attached operator computers including subagents', async () => {
    process.env.TEST_WORKSTATION_TOKEN = 'ws-token';
    const workstation = {
      id: 'workstation',
      owner: 'deployment' as const,
      type: 'attached' as const,
      baseURL: 'https://bridge.example',
      pairing: { workerId: 'ws-1', tokenEnv: 'TEST_WORKSTATION_TOKEN' },
    };
    const appCfg = {
      endpoints: {
        agents: {
          capabilities: [...defaultAgentCapabilities, AgentCapabilities.stateful_code_sessions],
          statefulCodeSessions: { environments: [workstation] },
        },
      },
    } as unknown as AppConfig;
    const mockWorker = (workspaceInstances?: ['git_worktree']) =>
      jest.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(
          JSON.stringify({
            protocolVersion: 1,
            workerId: 'ws-1',
            online: true,
            ready: true,
            leaseExpiresInMs: 45_000,
            capabilities: {
              statefulWorkspace: true,
              sandboxProfile: 'anthropic-srt',
              runtimes: ['bash'],
              workspaceTools: {
                protocolVersion: 1,
                operations: ['read_file', 'write_file', 'execute_command'],
                workspaces: [
                  {
                    id: 'repo',
                    operations: ['read_file', 'write_file', 'execute_command'],
                    ...(workspaceInstances ? { workspaceInstances } : {}),
                  },
                ],
              },
            },
          }),
        ),
      );
    const withSubagent: World = {
      agent: { subagents: { enabled: true, agent_ids: ['sub'] } },
      others: [
        {
          id: 'sub',
          ...code({
            stateful_code_environment: 'conversation',
            code_environment_id: 'workstation',
          }),
        },
      ],
    };
    const deps: Partial<OwnAccessDependencies> = {
      getConfig: async () => appCfg,
      getAppConfig: async () => appCfg,
    };

    mockWorker(undefined);
    await expect(check(withSubagent, deps)).resolves.toBe(true);

    mockWorker(['git_worktree']);
    await expect(
      check(
        withSubagent,
        {
          ...deps,
          getConversationWorkspaces: async () => [
            { environmentId: 'workstation', workspaceId: 'repo', checkout: 'source' },
          ],
        },
        'convo-1',
      ),
    ).resolves.toBe(true);

    mockWorker(['git_worktree']);
    await expect(
      check(
        withSubagent,
        {
          ...deps,
          getConversationWorkspaces: async () => [
            { environmentId: 'workstation', workspaceId: 'repo' },
          ],
        },
        'convo-1',
      ),
    ).resolves.toBe('thread');
    delete process.env.TEST_WORKSTATION_TOKEN;
    jest.restoreAllMocks();
  });
});

/** What an agent has saved for one of its tools, for the address the server has now or had. */
const secrets =
  (fields: string[], where?: ParsedServerConfig): OwnAccessDependencies['findToolSecrets'] =>
  async () =>
    Promise.all(
      fields.map(async (field) => ({
        name: field,
        field,
        target: where && digestServerTarget(where),
        value: await encryptCredential('made-up'),
      })),
    );

describe('whether a run takes anything of its person where the agent has a secret', () => {
  const files = server({ customUserVars: { KEY: { title: 'Key' } } });
  const pair = server({ customUserVars: { KEY: { title: 'Key' }, TEAM: { title: 'Team' } } });
  const mine = { ...mail(), secret_tools: ['mcp_mail'] };
  const weather = { tools: ['open_weather'], secret_tools: ['open_weather'] };

  it('says no for a server and a tool that take everything from the agent', async () => {
    await expect(
      check(
        { agent: mine, servers: { mail: files } },
        { findToolSecrets: secrets(['KEY'], files) },
      ),
    ).resolves.toBe(false);
    await expect(
      check(
        { agent: weather, saved: ['WEATHER_KEY'] },
        { findToolSecrets: secrets(['WEATHER_KEY']) },
      ),
    ).resolves.toBe(false);
  });

  it('says yes when another agent of the run uses the same server without a secret', async () => {
    const world = {
      agent: { ...mine, edges: [{ from: 'main', to: 'second', edgeType: 'handoff' as const }] },
      others: [{ id: 'second', ...mail() }],
      servers: { mail: files },
    };
    await expect(check(world, { findToolSecrets: secrets(['KEY'], files) })).resolves.toBe(true);
  });

  it('says yes for a server with a field that the person fills', async () => {
    const world = { agent: mine, servers: { mail: pair } };
    await expect(check(world, { findToolSecrets: secrets(['KEY'], pair) })).resolves.toBe(true);
  });

  it.each<[string, World, OwnAccessDependencies['findToolSecrets']]>([
    ['a server whose secret is missing', { agent: mine, servers: { mail: files } }, secrets([])],
    [
      'a server whose secret was saved for another address',
      { agent: mine, servers: { mail: files } },
      secrets(['KEY'], server({ ...files, url: 'https://before.example.com' })),
    ],
    ['a tool whose secret is missing', { agent: weather }, secrets([])],
    ['a tool whose secret leaves a field unfilled', { agent: weather }, secrets(['OTHER_KEY'])],
    [
      'a tool whose secret cannot be looked up',
      { agent: weather },
      async () => {
        throw new Error('database down');
      },
    ],
  ])('says yes for %s', async (_name, world, findToolSecrets) => {
    await expect(check(world, { findToolSecrets })).resolves.toBe(true);
  });
});
