import { Readable } from 'stream';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels, logger } from '@librechat/data-schemas';
import {
  EModelEndpoint,
  PermissionBits,
  AgentCapabilities,
  exhibitsConfigSchema,
} from 'librechat-data-provider';
import type { AppConfig, IMongoFile } from '@librechat/data-schemas';
import type { ChatAgentContext, ChatRunDeps, ChatRun } from './prepare';
import type { ExecutionContext } from '~/agents/authority/context';
import type { RunTrigger } from '~/agents/authority/trigger';
import type { RequestBody } from '~/types/http';
import type { TurnScope } from '~/agents/scope';
import type { TurnFacts } from './turn.helper';
import { endMCPLoad, PreflightError, noteMCPLoadFailure } from '~/agents/authority/readiness';
import { DISCORD_ASK_EVENT, DISCORD_EVENT_SOURCE, SUBSCRIPTION_SOURCE } from './origin';
import { user, config, makeAgent, makeConfig } from './__tests__/helpers/agents';
import { resolveAlwaysApplySkills, resolveManualSkills } from '~/agents/skills';
import { primeInvokedSkillsForProfiles } from '~/agents/skillFiles';
import { makeRunFiles, makeStore } from './__tests__/helpers/host';
import { createCodeApiUploadRegistry } from '~/utils/code';
import { AgentNotFoundError } from '~/agents/errors';
import { getMCPRequestContext } from '~/mcp/request';
import { createTurnUsage } from '~/insights/record';
import { createTurnScope } from '~/agents/scope';
import { applyTurnMemoryPolicy } from './policy';
import { readChatTurnState } from './state';
import { prepareChatRun } from './prepare';
import { setTurn } from './turn.helper';

const PRIMARY_ID = 'agent_primary';

/** A run an event started with an API key, whose MCP choice the key decides. */
const keyRun: ExecutionContext = {
  principal: { userId: 'user-1' },
  source: {
    type: 'trigger',
    manual: false,
    resumed: false,
    subject: { kind: 'key', id: 'key-1' },
  },
  unattended: true,
};

function setup({ strict = false }: { strict?: boolean } = {}) {
  const calls: string[] = [];
  const note =
    <T>(name: string, value: T) =>
    async (): Promise<T> => {
      calls.push(name);
      return value;
    };
  const appConfig: AppConfig = {
    ...config,
    endpoints: {
      agents: { capabilities: [AgentCapabilities.skills, AgentCapabilities.execute_code] },
    },
  };
  const scope: TurnScope = { user, config: appConfig, body: { conversationId: 'convo-1' } };
  const run: ChatRun = {
    scope,
    streamId: 'stream-1',
    signal: new AbortController().signal,
    requestFiles: [],
    endpointOption: {
      agent: Promise.resolve(makeAgent(PRIMARY_ID)),
      model_parameters: { model: 'gpt-test' },
    },
  };
  const deps: ChatRunDeps = {
    db: {
      getConvo: jest.fn(note('conversation', null)),
      getFiles: jest.fn(async () => []),
      getMessages: jest.fn(async () => []),
      getUserById: jest.fn(note('skill states', null)),
      getRoleByName: jest.fn(note('projects role', null)),
      getProjectFiles: jest.fn(note('project files', [])),
      getChatProjectGrant: jest.fn(note('project grant', null)),
      getAgentApiKeyById: jest.fn(note('strict choice', { mcpStrict: strict })),
      readScheduleRetryCodeEnvironmentDecision: jest.fn(async () => null),
      readAdmittedConvoCodeEnvironmentDecision: jest.fn(async () => null),
    },
    rag: {},
    tools: {
      createArtifactToolEnd: () => jest.fn(async () => undefined),
      keptCalls: undefined,
      loadForExecution: jest.fn(async () => ({ loadedTools: [] })),
      enrichLoaded: ({ result }) => result,
      getActionObserver: () => undefined,
      getDetachedActions: () => undefined,
      createProvisionFiles: () => async () => undefined,
      persistBackgroundCodeResult: undefined,
      backgroundCompletion: { persist: jest.fn(async () => true), claim: jest.fn() },
      emitAttachment: jest.fn(),
      emitPtcProgress: jest.fn(),
      emitToolProgress: jest.fn(),
      skillTools: {},
      primer: {
        getAuthHeaders: jest.fn(async () => ({})),
        digestFile: jest.fn(async () => null),
        recordImport: jest.fn(async () => undefined),
      },
      createRunFiles: jest.fn(({ contexts }) => {
        calls.push('run files');
        return makeRunFiles(contexts).bindings;
      }),
      publishTaskActivity: jest.fn(async () => undefined),
    },
    subagents: {
      loadAgentCopy: jest.fn(async () => null),
      checkPermission: jest.fn(async () => true),
      getAppConfig: async () => appConfig,
      getAccessibleMcpServerNames: async () => [],
      buildAgentToolContext: (): ChatAgentContext => ({}),
      createProvisionFilesCallback: () => async () => undefined,
      threadStore: makeStore(),
    },
    skills: {
      listSkillsByAccess: undefined,
      listAlwaysApplySkills: undefined,
      getSkillByName: undefined,
      canCreate: jest.fn(note('skill create', false)),
      findPlugins: jest.fn(async () => []),
      findAccessible: jest.fn(async ({ requiredPermissions }) => {
        calls.push(requiredPermissions === PermissionBits.VIEW ? 'skills view' : 'skills edit');
        return [];
      }),
      prime: jest.fn(async () => ({})),
    },
    resolveToolRoleGrants: jest.fn(
      note('role grants', { runCode: true, fileSearch: true, webSearch: true, skills: true }),
    ),
    resolveMemoryAvailability: jest.fn(note('memory', false)),
    resolveLinkedInstructions: undefined,
    initializeAgent: jest.fn(async ({ agent }) => {
      calls.push(`agent:${agent.id}`);
      return makeConfig(agent);
    }),
    validateAgentModel: jest.fn(note('agent model', { isValid: true })),
    loadAgentTools: jest.fn(async () => ({ tools: [] })),
    discoverConnectedAgents: jest.fn(async () => {
      calls.push('connected agents');
      return { agentConfigs: new Map(), edges: [], skippedAgentIds: new Set<string>() };
    }),
    processAddedConvo: jest.fn(note('added agent', {})),
    getCustomEndpointConfig: jest.fn(),
    getTokenConfigStore: () => undefined,
  };
  return { run, deps, scope, calls };
}

/** What `initializeAgent` passes the loader for an agent with one tool. */
const toolLoad = {
  agentId: PRIMARY_ID,
  provider: 'openAI',
  model: 'gpt-test',
  tools: ['web_search'],
  tool_options: undefined,
  secret_tools: undefined,
  tool_resources: undefined,
  codeExecutionContext: makeConfig(makeAgent(PRIMARY_ID)).codeExecutionContext,
};

describe('File Search in a chat without a saved agent', () => {
  it.each<[string, boolean | undefined, string[]]>([
    ['not chosen', undefined, ['file_search']],
    ['switched off', false, []],
  ])('is settled before the tools load: %s', async (_label, fileSearchToggle, tools) => {
    const { run, deps, scope } = setup();
    scope.config.endpoints!.agents!.capabilities = [AgentCapabilities.file_search];
    scope.body.parentMessageId = 'first';
    run.endpointOption.endpoint = EModelEndpoint.openAI;
    deps.rag.url = 'http://rag.test';
    deps.db.getMessages = async () => [{ messageId: 'first', files: [{ file_id: 'indexed' }] }];
    jest
      .mocked(deps.db.getFiles)
      .mockResolvedValue([{ file_id: 'indexed', embedded: true } as IMongoFile]);
    await prepareChatRun({ ...run, fileSearchToggle }, deps);
    expect(jest.mocked(deps.initializeAgent).mock.calls[0][0].agent.tools ?? []).toEqual(tools);
  });

  it('can be done without the tool once every agent is ready', async () => {
    const { run, deps, scope } = setup();
    run.endpointOption.endpoint = EModelEndpoint.openAI;
    const initialize = jest.mocked(deps.initializeAgent).getMockImplementation()!;
    jest.mocked(deps.initializeAgent).mockImplementation(async (...args) => ({
      ...(await initialize(...args)),
      tools: [],
      toolDefinitions: [{ name: 'file_search' }],
    }));
    await prepareChatRun(run, deps);
    expect(readChatTurnState(scope).fileSearch?.handler).toBeDefined();
  });

  it('asks the role before it reads a file', async () => {
    const { run, deps, scope } = setup();
    scope.config.endpoints!.agents!.capabilities = [AgentCapabilities.file_search];
    scope.body.parentMessageId = 'first';
    run.endpointOption.endpoint = EModelEndpoint.openAI;
    deps.rag.url = 'http://rag.test';
    const denied = { runCode: true, fileSearch: false, webSearch: true, skills: true };
    jest.mocked(deps.resolveToolRoleGrants).mockResolvedValue(denied);
    await prepareChatRun(run, deps);
    expect(deps.db.getMessages).not.toHaveBeenCalled();
    expect(deps.db.getFiles).not.toHaveBeenCalled();
  });
});

describe('visuals in the answer of a chat run', () => {
  const event = (type: string, source: object) => ({
    agentTrigger: { event: { id: 'event-1', type, occurredAt: 1, source } },
  });

  it.each<[string, boolean, TurnFacts, RunTrigger | undefined]>([
    ['a message in the web chat', true, {}, undefined],
    ['a run of a schedule', true, { triggered: true, scheduled: true }, undefined],
    [
      'a message sent in Discord',
      false,
      { triggered: true, body: event(DISCORD_ASK_EVENT, { type: DISCORD_EVENT_SOURCE, id: 'd' }) },
      undefined,
    ],
    [
      'an event of a subscription',
      false,
      { triggered: true, body: event('comment', { type: SUBSCRIPTION_SOURCE, id: 's' }) },
      undefined,
    ],
    [
      'an event sent with an API key',
      false,
      { triggered: true, body: event('lead', { type: 'remote_api_key', id: 'key-1' }) },
      undefined,
    ],
    [
      'the answer to a question of a Discord run',
      false,
      {},
      { delivery: { event: { type: DISCORD_ASK_EVENT } } } as unknown as RunTrigger,
    ],
    ['a bound thread of a subagent', false, { triggered: true, eventBinding: {} }, undefined],
  ])('are offered or not for %s', async (_, offered, facts, restored) => {
    const { run, deps, scope } = setup();
    scope.config.endpoints!.agents!.capabilities = [
      AgentCapabilities.visuals,
      AgentCapabilities.custom_visuals,
    ];
    scope.config.exhibits = exhibitsConfigSchema.parse({
      origin: { url: 'https://artifacts.example.com' },
    });
    jest.replaceProperty(process, 'env', {
      ...process.env,
      DOMAIN_CLIENT: 'https://chat.example.com',
      CREDS_KEY: 'c3'.repeat(32),
    });
    const turn = Object.assign(scope, { body: { ...scope.body, ...(facts.body ?? {}) } });
    setTurn(turn, facts);
    /** What the web chat does before the run. A bound thread has to be told from its binding. */
    if (facts.eventBinding == null) applyTurnMemoryPolicy(turn, restored);
    await prepareChatRun(run, deps);
    expect(deps.initializeAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        visualsAvailable: offered,
        customVisuals: offered
          ? expect.objectContaining({ url: 'https://artifacts.example.com/exhibit/visual' })
          : undefined,
      }),
    );
  });
});

describe('prepareChatRun', () => {
  it('counts a shared skill once across the added agent and foreground tools', async () => {
    const { run, deps } = setup();
    const recorded: string[] = [];
    run.turnUsage = createTurnUsage({
      enabled: true,
      user,
      secret: 'test',
      write: async (...uses) => {
        recorded.push(...uses.map(({ itemId }) => itemId));
      },
    });
    deps.processAddedConvo = async ({ turnUsage }) => {
      turnUsage?.skill('shared');
      turnUsage?.skill('added');
      return {};
    };

    const { toolExecuteOptions } = await prepareChatRun(run, deps);
    toolExecuteOptions.turnUsage?.skill('shared');
    toolExecuteOptions.turnUsage?.skill('foreground');
    await new Promise((resolve) => setImmediate(resolve));
    expect(recorded).toEqual(['shared', 'added', 'foreground']);
  });

  it('starts every independent read before any of them has finished', async () => {
    const { run, deps, calls } = setup();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const hold =
      <T>(name: string, value: T) =>
      async (): Promise<T> => {
        calls.push(name);
        await held;
        return value;
      };
    deps.db.getConvo = hold('conversation', null);
    deps.skills.canCreate = hold('skill create', false);
    deps.skills.findAccessible = async ({ requiredPermissions }) => {
      calls.push(requiredPermissions === PermissionBits.VIEW ? 'skills view' : 'skills edit');
      await held;
      return [];
    };
    deps.resolveToolRoleGrants = hold('role grants', {
      runCode: true,
      fileSearch: true,
      webSearch: true,
      skills: true,
    });
    deps.resolveMemoryAvailability = hold('memory', false);
    deps.validateAgentModel = hold('agent model', { isValid: true });

    const prepared = prepareChatRun(run, deps);
    await new Promise((resolve) => setImmediate(resolve));

    expect([...calls].sort()).toEqual([
      'agent model',
      'conversation',
      'memory',
      'role grants',
      'skill create',
      'skills edit',
      'skills view',
    ]);
    release();
    await prepared;
  });

  it.each([
    { turn: 'a new', isResume: false, anchor: 'earlier-reply' },
    { turn: 'a resumed', isResume: true, anchor: 'own-reply' },
  ])('looks up the files of $turn turn from $anchor', async ({ isResume, anchor }) => {
    const { run, deps, scope } = setup();
    scope.body.parentMessageId = 'earlier-reply';

    await prepareChatRun({ ...run, isResume, foregroundRunId: 'own-reply' }, deps);

    const params = expect.objectContaining({ parentMessageId: anchor });
    expect(deps.initializeAgent).toHaveBeenCalledWith(params);
    expect(deps.processAddedConvo).toHaveBeenCalledWith(params);
    expect(deps.discoverConnectedAgents).toHaveBeenCalledWith(params, expect.any(Function));
  });

  it('settles where code runs before it loads any tool', async () => {
    const { run, deps, scope } = setup();
    const seen: unknown[] = [];
    deps.loadAgentTools = async (load) => {
      seen.push(
        readChatTurnState(scope).codeEnvironment?.mode,
        scope.body.codeEnvironmentMode,
        load.requestBody?.codeEnvironmentMode,
      );
      return { tools: [] };
    };
    deps.initializeAgent = async ({ agent, loadTools, requestBody }) => {
      await loadTools?.({ ...toolLoad, requestBody });
      return makeConfig(agent);
    };

    await prepareChatRun(run, deps);

    expect(seen).toEqual(['without_attached', 'without_attached', 'without_attached']);
  });

  describe("a key's event run", () => {
    /** The added agent's tools load without a server its user must sign in to. */
    const missServer = ({ deps, scope, calls }: ReturnType<typeof setup>) => {
      deps.processAddedConvo = async () => {
        calls.push('added agent');
        const context = getMCPRequestContext(scope, undefined, { cleanupOnResponse: false });
        noteMCPLoadFailure(context, 'warehouse', { reason: 'oauth_required' });
        endMCPLoad(context, 'agent_added', [{ server: 'warehouse', listed: false }]);
        return {};
      };
    };

    it('is refused after the last agent loaded, before its files are bound, when strict', async () => {
      const host = setup({ strict: true });
      missServer(host);

      await expect(
        prepareChatRun({ ...host.run, runContext: keyRun }, host.deps),
      ).rejects.toBeInstanceOf(PreflightError);

      expect(host.calls.slice(host.calls.indexOf('strict choice'))).toEqual([
        'strict choice',
        `agent:${PRIMARY_ID}`,
        'connected agents',
        'added agent',
      ]);
    });

    it('goes on without the server when not strict', async () => {
      const host = setup();
      missServer(host);

      await prepareChatRun({ ...host.run, runContext: keyRun }, host.deps);

      expect(host.calls.slice(-2)).toEqual(['added agent', 'run files']);
    });
  });

  it('logs a tool load that failed, and stops for one the run cannot go on without', async () => {
    const { run, deps } = setup();
    const logged = jest.spyOn(logger, 'error').mockImplementation(() => logger);
    const results: unknown[] = [];
    deps.initializeAgent = async ({ agent, loadTools }) => {
      results.push(await loadTools?.(toolLoad));
      return makeConfig(agent);
    };
    const failure = new Error('tool service unavailable');
    deps.loadAgentTools = jest.fn().mockRejectedValueOnce(failure);
    await prepareChatRun(run, deps);

    expect(results).toEqual([null]);
    expect(logged).toHaveBeenCalledWith(`Error loading tools for agent ${PRIMARY_ID}`, failure);

    const fatal = new PreflightError([]);
    deps.loadAgentTools = jest.fn().mockRejectedValueOnce(fatal);
    const again = { ...run.endpointOption, agent: Promise.resolve(makeAgent(PRIMARY_ID)) };
    await expect(prepareChatRun({ ...run, endpointOption: again }, deps)).rejects.toBe(fatal);
    logged.mockRestore();
  });

  it('leaves the project context, the conversation and the decision on the scope', async () => {
    const { run, deps, scope } = setup();

    const prepared = await prepareChatRun(run, deps);

    expect(scope).toMatchObject({
      chatProjectContextEnabled: true,
      body: { conversationId: 'convo-1', codeEnvironmentMode: 'without_attached' },
    });
    expect(scope).toHaveProperty('resolvedConversation', null);
    expect(scope).toHaveProperty('chatProjectContext');
    expect(prepared.requestBody).toMatchObject({ codeEnvironmentMode: 'without_attached' });
    expect(run.endpointOption).not.toHaveProperty('agent');
  });

  it('prepares a run no request started, and writes only where its code runs to the body', async () => {
    const { run, deps } = setup();
    const written = new Set<PropertyKey>();
    const body: RequestBody = { conversationId: 'convo-1', codeWorkspaces: [] };
    const scope = createTurnScope({ ...run.scope, body });
    scope.body = new Proxy(scope.body, {
      defineProperty: (target, key, descriptor) => {
        written.add(key);
        return Reflect.defineProperty(target, key, descriptor);
      },
      deleteProperty: (target, key) => {
        written.add(key);
        return Reflect.deleteProperty(target, key);
      },
    });

    const prepared = await prepareChatRun({ ...run, scope }, deps);

    expect(prepared.primaryConfig.id).toBe(PRIMARY_ID);
    expect([...written].sort()).toEqual(['codeEnvironmentMode', 'codeWorkspaces']);
    // The caller's own body is not the run's.
    expect(body).toEqual({ conversationId: 'convo-1', codeWorkspaces: [] });
  });

  it('fails before any agent is set up when the agent is gone', async () => {
    const { run, deps } = setup();
    run.endpointOption.agent = jest.fn().mockResolvedValueOnce(null)();

    await expect(prepareChatRun(run, deps)).rejects.toBeInstanceOf(AgentNotFoundError);

    expect(deps.initializeAgent).not.toHaveBeenCalled();
  });
});

describe('skills a chat turn loads itself', () => {
  const author = new Types.ObjectId();
  let mongoServer: MongoMemoryServer;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    createModels(mongoose);
    await mongoose.connect(mongoServer.getUri());
  });

  afterEach(async () => {
    await mongoose.models.Skill.deleteMany({});
    await mongoose.models.SkillFile.deleteMany({});
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  /** A stored skill with one bundled script. The latest created is the newest by name. */
  async function makeSkill(name: string, fields: object = {}) {
    const skill = await mongoose.models.Skill.create({
      name,
      description: `Use ${name}`,
      body: `Run scripts/${name}.py`,
      author,
      authorName: 'Author',
      version: 1,
      fileCount: 1,
      ...fields,
    });
    await mongoose.models.SkillFile.create({
      skillId: skill._id,
      relativePath: 'scripts/run.py',
      file_id: `file-${skill._id}`,
      filename: 'run.py',
      filepath: `/storage/${skill._id}/run.py`,
      source: 'local',
      mimeType: 'text/x-python',
      bytes: 5,
      author,
    });
    return skill._id as Types.ObjectId;
  }

  /** Prepares a turn that picks `names` with `$`. Storage and the code service are fakes. */
  async function prepare(names: string[], body: RequestBody = {}) {
    const { run, deps, scope } = setup();
    Object.assign(scope.body as RequestBody, body);
    const ids = (await mongoose.models.Skill.find().lean()).map((skill) => skill._id);
    const db = createMethods(mongoose);
    const access = { accessibleSkillIds: ids, userId: user.id, defaultActiveOnShare: true };
    const manual = await resolveManualSkills({
      ...access,
      names,
      getSkillByName: db.getSkillByName,
    });
    const always = await resolveAlwaysApplySkills({
      ...access,
      listAlwaysApplySkills: db.listAlwaysApplySkills,
    });
    const lookup = jest.fn(db.getSkillByName);
    const upload = jest.fn(
      async ({ id, files }: { id: string; files: { filename: string }[] }) => ({
        storage_session_id: `session-${id}`,
        files: files.map(({ filename }) => ({ fileId: `uploaded-${id}`, filename })),
      }),
    );
    deps.skills.findAccessible = jest.fn(async () => ids);
    deps.skills.prime = (input) =>
      primeInvokedSkillsForProfiles({
        ...input,
        req: { user: { id: user.id }, config: run.scope.config } as Parameters<
          typeof primeInvokedSkillsForProfiles
        >[0]['req'],
        uploadRegistry: createCodeApiUploadRegistry(),
        /* The use check has its own table. */
        checkSkillUse: () => ({ user: async () => null, accept: async () => true }),
        getSkillByName: lookup,
        listSkillFiles: db.listSkillFiles,
        getStrategyFunctions: () => ({
          getDownloadStream: async () => Readable.from(Buffer.from('print')),
        }),
        batchUploadCodeEnvFiles: upload,
      });
    deps.initializeAgent = jest.fn(async ({ agent }) => ({
      ...makeConfig(agent),
      codeEnvAvailable: true,
      manualSkillPrimes: manual,
      alwaysApplySkillPrimes: always,
    }));
    const prepared = await prepareChatRun(run, deps);
    return { upload, lookup, prime: prepared.primeInvokedSkills };
  }

  const uploadedIds = (upload: jest.Mock) => upload.mock.calls.map(([{ id }]) => id).sort();

  it('uploads the bundled files of manual and always-apply skills without a skill call', async () => {
    const manual = await makeSkill('manual-skill');
    const always = await makeSkill('always-skill', { alwaysApply: true });
    const { upload, lookup, prime } = await prepare(['manual-skill']);

    const primed = await prime?.([{ role: 'user', content: 'Run it' }]);

    expect(uploadedIds(upload)).toEqual([String(manual), String(always)].sort());
    expect(lookup).not.toHaveBeenCalled();
    const files = primed?.initialSessions?.get('execute_code')?.files ?? [];
    expect(files.map((file) => file.name).sort()).toEqual([
      'skills/always-skill/scripts/run.py',
      'skills/manual-skill/scripts/run.py',
    ]);
  });

  it('uploads the files of the skill it resolved when a newer one has the same name', async () => {
    const chosen = await makeSkill('shared-name');
    await makeSkill('shared-name', { author: new Types.ObjectId(), userInvocable: false });
    const { upload, prime } = await prepare(['shared-name']);

    await prime?.([{ role: 'user', content: 'Run it' }]);

    expect(uploadedIds(upload)).toEqual([String(chosen)]);
  });

  it('uploads nothing when a compaction summarizes the branch', async () => {
    await makeSkill('always-skill', { alwaysApply: true });
    const { upload, prime } = await prepare([], { compact: true });

    await prime?.([{ role: 'user', content: 'Run it' }]);

    expect(upload).not.toHaveBeenCalled();
  });
});
