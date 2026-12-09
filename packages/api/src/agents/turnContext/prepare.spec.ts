import type { TurnContextDb, TurnContextRequest } from './prepare';
import type { ContextEntry } from './registry';
import {
  scopeRunContext,
  prepareTurnContext,
  withContextAnchorSelect,
  withContextAnchorRead,
  storePendingContextAnchor,
} from './prepare';
import { applyResumedTurnContext, prepareResumedTurnContext } from './resume';
import { readConversationAnchor } from './anchor';

const ON = { endpoints: { agents: { promptCache: { stableContext: true } } } };
const ANCHOR: ContextEntry[] = [{ key: 'project', value: 'Anchored project.' }];

const history = (extra: Record<string, unknown> = {}) => [
  { messageId: 'u1', isCreatedByUser: true },
  { messageId: 'a1', isCreatedByUser: false },
  { messageId: 'u2', isCreatedByUser: true, ...extra },
];

const request = (overrides: Partial<TurnContextRequest> = {}): TurnContextRequest => ({
  user: { id: 'user-1' },
  config: ON,
  ...overrides,
});

const agent = () => ({
  provider: 'openAI',
  dynamicToolContextMap: { web_search: '# `web_search` Runtime Context' },
});

const renderAll = (
  prepared: Awaited<ReturnType<typeof prepareTurnContext>>,
  messages: ReturnType<typeof history>,
) =>
  messages.map((message, i) =>
    message.isCreatedByUser ? prepared?.ledger.lines(message, i)?.join('\n') : undefined,
  );

describe('prepareTurnContext', () => {
  const run = (
    req: TurnContextRequest,
    opts = {},
    messages = history(),
    extra: Partial<Parameters<typeof prepareTurnContext>[0]> = {},
  ) =>
    prepareTurnContext({
      req,
      agent: agent(),
      messages,
      opts,
      conversationId: 'c1',
      memories: Promise.resolve(undefined),
      db: { getConvoContextAnchor: jest.fn().mockResolvedValue(ANCHOR) },
      ...extra,
    });

  it('does not plan when the hidden servers cannot be read, which would bind hidden schemas', async () => {
    const reader = jest.fn().mockRejectedValue(new Error('config unreadable'));
    const req = request();
    await expect(
      run(req, {}, history(), { readers: { getHiddenServers: reader } }),
    ).rejects.toThrow('config unreadable');
    expect(reader).toHaveBeenCalledWith(req.user);
  });

  it('resolves the MCP config only for MCP tool groups, reading them with the agent connections', async () => {
    const resolveMCPConfig = jest.fn().mockResolvedValue({ files: {} });
    const getServerInstructions = jest.fn().mockResolvedValue({ files: 'Files rule' });
    const readers = { getHiddenServers: async () => new Set<string>(), getServerInstructions };
    const req = request();
    await run(req, {}, history(), { resolveMCPConfig, readers });
    expect(resolveMCPConfig).not.toHaveBeenCalled();

    const requestScopedConnections = { connections: new Map(), pending: new Map() };
    await run(req, {}, history(), {
      resolveMCPConfig,
      readers,
      agent: {
        ...agent(),
        id: 'agent_1',
        requestScopedConnections,
        toolDefinitions: [
          { name: 'search_mcp_files', description: 'Search.', serverName: 'files' },
        ],
      } as Parameters<typeof prepareTurnContext>[0]['agent'],
    });
    expect(resolveMCPConfig).toHaveBeenCalledTimes(1);
    expect(getServerInstructions).toHaveBeenCalledWith(['files'], { files: {} }, req.user, {
      requestScopedConnections,
      agentId: 'agent_1',
    });
  });

  it('stores the net change on the sent user message once the history pass renders it', async () => {
    const req = request();
    const messages = history();
    const prepared = await run(req, {}, messages);
    expect(req.turnContextUpdates).toBeUndefined();
    renderAll(prepared, messages);
    expect(prepared?.plan.currentEntries?.map(({ key }) => key)).toContain('runtime:web_search');
    expect(req.turnContextUpdates).toEqual({
      messageId: 'u2',
      entries: prepared?.plan.currentEntries,
    });
    expect(prepared?.pin).toEqual({ messageId: null, withheld: ['memory'] });
  });

  it('renders the stored updates of the message a regeneration repeats and writes nothing', async () => {
    const stored = [{ key: 'project', value: 'Regenerated project.' }];
    const req = request();
    const messages = history();
    const prepared = await run(req, { isRegenerate: true }, messages, {
      reusedUserMessage: { id: 'u2', contextUpdates: stored },
    });
    const texts = renderAll(prepared, messages);
    expect(texts[2]).toBe('Project guidance (replaces any earlier version):\nRegenerated project.');
    expect(req.turnContextUpdates).toBeUndefined();
    expect(prepared?.plan.currentEntries).toBeUndefined();
  });

  it('pins the anchor itself on the job while the segment it opened may not be stored yet', async () => {
    const prepared = await run(request(), {}, history(), {
      db: { getConvoContextAnchor: jest.fn().mockResolvedValue(null) },
    });
    expect(prepared?.pending).toEqual({
      messageId: null,
      conversationId: 'c1',
      anchor: prepared?.plan.anchor,
    });
    expect(prepared?.pin).toEqual({
      messageId: null,
      withheld: ['memory'],
      anchor: prepared?.plan.anchor,
    });
  });

  it('renders the sent message after retrieval when it is deferred', async () => {
    const req = request();
    const messages = history();
    const prepared = await run(req, {}, messages, { deferCurrent: true });
    expect(prepared?.ledger.deferredIndex).toBe(2);
    prepared?.ledger.setRetrievedContext?.('Passage 7919\n');
    expect(prepared?.ledger.lines(messages[2], 2)).toContain('Passage 7919');
    expect(req.turnContextUpdates?.entries).toContainEqual({ key: 'rag', value: 'Passage 7919' });
    expect(prepared?.plan.ragTexts).toEqual(['Passage 7919']);
  });

  it('prepares nothing, synchronously and reading no anchor, without stableContext or for a warm actor', () => {
    const getConvoContextAnchor = jest.fn();
    const off = run(request({ config: {} }), {}, history(), { db: { getConvoContextAnchor } });
    const warm = run(request(), {}, history(), {
      db: { getConvoContextAnchor },
      continuation: 'warm',
    });
    expect(off).toBeUndefined();
    expect(warm).toBeUndefined();
    expect(getConvoContextAnchor).not.toHaveBeenCalled();
  });
});

describe('prepareTurnContext without a tool dispatcher in the installed SDK', () => {
  afterEach(() => {
    jest.resetModules();
    jest.dontMock('@librechat/agents');
    jest.dontMock('@librechat/data-schemas');
  });

  it('keeps the tools as loaded and the rest of the turn context, and warns once', async () => {
    const warn = jest.fn();
    jest.resetModules();
    jest.doMock('@librechat/agents', () => ({
      ...jest.requireActual('@librechat/agents'),
      TOOL_DISPATCHER_NAME: undefined,
    }));
    jest.doMock('@librechat/data-schemas', () => ({
      ...jest.requireActual('@librechat/data-schemas'),
      logger: { warn, error: jest.fn(), debug: jest.fn(), info: jest.fn() },
    }));
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { prepareTurnContext: prepare } = require('./prepare') as typeof import('./prepare');
    const turn = async () => {
      const messages = history();
      const prepared = await prepare({
        req: request(),
        agent: { ...agent(), toolDefinitions: [{ name: 'search_mcp_alpha', serverName: 'alpha' }] },
        messages,
        conversationId: 'c1',
        memories: Promise.resolve(undefined),
        db: { getConvoContextAnchor: jest.fn().mockResolvedValue(ANCHOR) },
        readers: { getHiddenServers: async () => new Set() },
      });
      renderAll(prepared, messages);
      return prepared;
    };
    const first = await turn();
    const second = await turn();
    expect(first?.tools()).toBeUndefined();
    expect(second?.tools()).toBeUndefined();
    expect(first?.plan.currentEntries?.map(({ key }) => key)).toContain('runtime:web_search');
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('prepareTurnContext memory', () => {
  const EMPTY = { withKeys: '', withoutKeys: '' };
  const anchored = async ({
    memories,
    inlineTools = false,
  }: {
    memories?: { withKeys?: string; withoutKeys?: string };
    inlineTools?: boolean;
  }) => {
    const primary = { ...agent(), ...(inlineTools ? { memoryToolsRegistered: true } : {}) };
    const prepared = await prepareTurnContext({
      req: request({ config: ON }),
      agent: primary,
      messages: history(),
      memories: Promise.resolve(memories),
      conversationId: 'c1',
      db: { getConvoContextAnchor: jest.fn().mockResolvedValue(null) },
    });
    return prepared?.plan.anchor?.find(({ key }) => key === 'memory')?.value;
  };

  it('anchors no memory notice for an agent that cannot use memory while the store is empty', async () => {
    expect(await anchored({ memories: EMPTY })).toBeUndefined();
    expect(await anchored({ memories: EMPTY, inlineTools: true })).toBeDefined();
  });

  it('keeps the retrieved context and the shared memory out of the tail of conversation agents', async () => {
    const primary = { ...agent(), memoryToolsRegistered: true };
    const handoff = { ...agent(), memoryToolsRegistered: true };
    const isolated = { ...agent() };
    const prepared = await prepareTurnContext({
      req: request(),
      agent: primary,
      agents: [handoff],
      messages: history(),
      memories: Promise.resolve(undefined),
      db: { getConvoContextAnchor: jest.fn().mockResolvedValue(ANCHOR) },
    });
    const live = { rag: 'Passage', memory: 'Memory', agentFiles: 'Files' };
    expect(scopeRunContext(prepared, handoff, live)).toEqual({
      rag: undefined,
      memory: undefined,
      agentFiles: 'Files',
    });
    expect(scopeRunContext(prepared, isolated, live)).toEqual(live);
    expect(scopeRunContext(undefined, handoff, live)).toBe(live);
  });
});

describe('prepareTurnContext resets', () => {
  const agentOf = (provider: string, promptCache: boolean, model: string) => ({
    provider,
    model_parameters: { model, promptCache },
    dynamicToolContextMap: {},
  });
  const turn = (agent: ReturnType<typeof agentOf>, anchor: readonly ContextEntry[] | null) =>
    prepareTurnContext({
      req: request(),
      agent,
      messages: history(),
      conversationId: 'c1',
      memories: Promise.resolve(undefined),
      db: { getConvoContextAnchor: jest.fn().mockResolvedValue(anchor) },
      readers: { getHiddenServers: async () => new Set() },
    });

  it.each([
    ['anthropic', true, true],
    ['openrouter', true, true],
    ['bedrock', true, true],
    ['anthropic', false, false],
    ['openAI', true, false],
    ['google', true, false],
  ])('reports a model change for %s with promptCache %s: %s', async (provider, cache, reported) => {
    const first = await turn(agentOf(provider, cache, 'model-a'), null);
    const second = await turn(agentOf(provider, cache, 'model-b'), first?.plan.anchor ?? null);
    expect(second?.plan.reset).toEqual(['model']);
    expect(second?.pin).toMatchObject({ messageId: 'u2', anchor: second?.plan.anchor });
    expect(second?.metadata).toEqual(reported ? { promptCacheReset: ['model'] } : undefined);
  });
});

describe('readConversationAnchor', () => {
  it('uses the conversation the ingress read, without a read of its own', async () => {
    const getConvoContextAnchor = jest.fn();
    const anchor = await readConversationAnchor({
      req: request({ resolvedConversation: { contextAnchor: ANCHOR } }),
      conversationId: 'c1',
      db: { getConvoContextAnchor },
    });
    expect(anchor).toEqual(ANCHOR);
    expect(getConvoContextAnchor).not.toHaveBeenCalled();
  });
});

describe('withContextAnchorSelect', () => {
  it('adds the anchor to a conversation read only with stableContext', () => {
    expect(withContextAnchorSelect(ON, '-messages')).toBe('-messages +contextAnchor');
    expect(withContextAnchorSelect(ON)).toBe('+contextAnchor');
    expect(withContextAnchorSelect({}, '-messages')).toBe('-messages');
    expect(withContextAnchorSelect(undefined)).toBeUndefined();
  });
});

describe('withContextAnchorRead', () => {
  it('adds the anchor to the getConvo options only with stableContext', () => {
    const options = { omitMessages: true };
    expect(withContextAnchorRead(ON, options)).toEqual({ omitMessages: true, contextAnchor: true });
    expect(withContextAnchorRead(ON)).toEqual({ contextAnchor: true });
    expect(withContextAnchorRead({}, options)).toBe(options);
    expect(withContextAnchorRead(undefined)).toBeUndefined();
  });
});

describe('prepareResumedTurnContext', () => {
  const resume = (
    pin: Parameters<typeof prepareResumedTurnContext>[0]['pin'],
    db: Parameters<typeof prepareResumedTurnContext>[0]['db'],
    req = request(),
  ) => prepareResumedTurnContext({ req, agent: agent(), conversationId: 'c1', pin, db });

  it('renders the pinned anchor of a segment the paused turn opened, with no read', async () => {
    const getConvoContextAnchor = jest.fn();
    const getMessages = jest.fn();
    const resumed = await resume(
      { messageId: null, withheld: [], anchor: ANCHOR },
      { getConvoContextAnchor, getMessages },
    );
    expect(resumed?.block).toBe('Anchored project.');
    expect(resumed?.pending).toEqual({ messageId: null, conversationId: 'c1', anchor: ANCHOR });
    expect(getConvoContextAnchor).not.toHaveBeenCalled();
    expect(getMessages).not.toHaveBeenCalled();
  });

  it('reads a stored anchor once, from the conversation the resume read or the summary message', async () => {
    const getMessages = jest.fn().mockResolvedValue([{ contextAnchor: ANCHOR }]);
    const fromConversation = await resume(
      { messageId: null, withheld: [] },
      { getMessages },
      request({ resolvedConversation: { contextAnchor: ANCHOR } }),
    );
    expect(fromConversation?.block).toBe('Anchored project.');
    expect(getMessages).not.toHaveBeenCalled();

    const fromSummary = await resume({ messageId: 'a1', withheld: [] }, { getMessages });
    expect(fromSummary?.block).toBe('Anchored project.');
    expect(fromSummary?.pending).toBeUndefined();
    expect(getMessages).toHaveBeenCalledTimes(1);
    expect(getMessages).toHaveBeenCalledWith(
      { conversationId: 'c1', user: 'user-1', messageId: 'a1' },
      'messageId contextAnchor',
    );
  });

  it('keeps memory withheld at the pause out of the resumed prompt and its inspection', async () => {
    const anchor = [...ANCHOR, { key: 'memory', value: 'Likes tea.' }];
    const resumed = await resume({ messageId: null, withheld: ['memory'], anchor }, {});
    expect(resumed?.block).toBe('Anchored project.');
    expect(resumed?.memoryTexts).toEqual([]);
    const shown = await resume({ messageId: null, withheld: [], anchor }, {});
    expect(shown?.memoryTexts).toEqual(['Likes tea.']);
  });

  it('applies the anchor to the agent and returns what is still to store', async () => {
    const resumed = await resume({ messageId: null, withheld: [], anchor: ANCHOR }, {});
    const pending = applyResumedTurnContext(resumed, request());
    expect(resumed?.primary).toMatchObject({ additional_instructions: 'Anchored project.' });
    expect(pending).toEqual(resumed?.pending);
    expect(applyResumedTurnContext(undefined, request())).toBeUndefined();
  });

  it('leaves the prompt live without a pin or stableContext', async () => {
    expect(await resume(undefined, {})).toBeUndefined();
    expect(
      await resume({ messageId: null, withheld: [], anchor: ANCHOR }, {}, request({ config: {} })),
    ).toBeUndefined();
  });
});

describe('storePendingContextAnchor', () => {
  const db = (stored = true): TurnContextDb => ({
    setConvoContextAnchor: jest.fn().mockResolvedValue(stored),
    setMessageContextAnchor: jest.fn().mockResolvedValue(stored),
  });

  it('stores a conversation anchor and a summary message anchor with their own method', async () => {
    const methods = db();
    const conversation = await storePendingContextAnchor({
      pending: { messageId: null, conversationId: 'c1', anchor: ANCHOR },
      userId: 'user-1',
      db: methods,
    });
    await storePendingContextAnchor({
      pending: { messageId: 'a1', conversationId: 'c1', anchor: ANCHOR },
      userId: 'user-1',
      db: methods,
    });
    expect(conversation).toBeUndefined();
    expect(methods.setConvoContextAnchor).toHaveBeenCalledWith({
      user: 'user-1',
      conversationId: 'c1',
      anchor: ANCHOR,
    });
    expect(methods.setMessageContextAnchor).toHaveBeenCalledWith({
      user: 'user-1',
      messageId: 'a1',
      anchor: ANCHOR,
    });
  });

  it('keeps the anchor pending while its conversation does not exist', async () => {
    const pending = { messageId: null, conversationId: 'c1', anchor: ANCHOR };
    expect(await storePendingContextAnchor({ pending, userId: 'user-1', db: db(false) })).toBe(
      pending,
    );
  });
});
