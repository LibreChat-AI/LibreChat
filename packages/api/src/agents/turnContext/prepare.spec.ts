import type { TurnContextDb, TurnContextRequest } from './prepare';
import type { ContextEntry } from './registry';
import {
  scopeRunContext,
  prepareTurnContext,
  withContextAnchorSelect,
  withContextAnchorRead,
  storePendingContextAnchor,
} from './prepare';
import {
  ResumeMemoryAccessError,
  applyResumedTurnContext,
  prepareResumedTurnContext,
} from './resume';
import { ContextPartKeys, contributeContext } from '../systemParts';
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

  it('persists an empty update list on sends with no changes so regeneration replays the original turn', async () => {
    const req = request();
    const firstTurn = [{ messageId: 'u1', isCreatedByUser: true }];
    const opened = await run(req, {}, firstTurn, {
      db: { getConvoContextAnchor: jest.fn().mockResolvedValue(null) },
    });
    renderAll(opened, firstTurn);
    expect(req.turnContextUpdates).toEqual({ messageId: 'u1', entries: [] });

    /** Live context changes before regenerating u1: the persisted `[]` distinguishes
     *  a ledgered turn with no changes from a legacy turn without ledger metadata. */
    const regenReq = request();
    const edited = {
      ...agent(),
      dynamicToolContextMap: { web_search: '# Updated `web_search` Runtime Context' },
    };
    const regenerated = await prepareTurnContext({
      req: regenReq,
      agent: edited,
      messages: firstTurn,
      opts: { isRegenerate: true },
      reusedUserMessage: { id: 'u1', contextUpdates: [] },
      conversationId: 'c1',
      memories: Promise.resolve(undefined),
      db: { getConvoContextAnchor: jest.fn().mockResolvedValue(opened?.plan.anchor ?? null) },
    });
    const texts = renderAll(regenerated, firstTurn);
    expect(texts).toEqual([undefined]);
    expect(regenReq.turnContextUpdates).toBeUndefined();
    expect(regenerated?.plan.currentEntries).toBeUndefined();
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

  it('re-emits effective context on the current turn when earlier update messages are pruned from the window', async () => {
    const updatedProject = 'Updated project.';
    const turnAgent: { provider: string; additional_instructions?: string } = {
      provider: 'openAI',
    };
    contributeContext(turnAgent, ContextPartKeys.project, updatedProject);

    const messages = [
      { messageId: 'u1', isCreatedByUser: true, contextUpdates: [] },
      { messageId: 'a1', isCreatedByUser: false },
      {
        messageId: 'u2',
        isCreatedByUser: true,
        contextUpdates: [{ key: ContextPartKeys.project, value: updatedProject }],
      },
      { messageId: 'a2', isCreatedByUser: false },
      { messageId: 'u3', isCreatedByUser: true },
    ];
    /** Large window: u2 stays retained, so u3 emits no duplicate project update. */
    const unprunedReq = request();
    const unpruned = await prepareTurnContext({
      req: unprunedReq,
      agent: turnAgent,
      messages,
      conversationId: 'c1',
      memories: Promise.resolve(undefined),
      maxContextTokens: 10000,
      db: { getConvoContextAnchor: jest.fn().mockResolvedValue(ANCHOR) },
    });
    unpruned?.ledger.setTokenCounts?.({ 0: 10, 1: 10, 2: 20, 3: 500, 4: 10 });
    const unprunedLines = renderAll(unpruned, messages);
    expect(unprunedLines[4]).toBeUndefined();
    expect(unprunedReq.turnContextUpdates).toEqual({ messageId: 'u3', entries: [] });

    /** Tight window: a2 pushes u2 outside the retained budget, so u3 restates Updated project. */
    const prunedReq = request();
    const pruned = await prepareTurnContext({
      req: prunedReq,
      agent: turnAgent,
      messages,
      conversationId: 'c1',
      memories: Promise.resolve(undefined),
      maxContextTokens: 400,
      db: { getConvoContextAnchor: jest.fn().mockResolvedValue(ANCHOR) },
    });
    pruned?.ledger.setTokenCounts?.({ 0: 10, 1: 10, 2: 20, 3: 500, 4: 10 });
    const prunedLines = renderAll(pruned, messages);
    expect(prunedLines[4]).toContain(updatedProject);
    expect(prunedReq.turnContextUpdates).toEqual({
      messageId: 'u3',
      entries: [{ key: ContextPartKeys.project, value: updatedProject }],
    });

    /** Turn 4: u2 is still pruned while u3 stays retained, so u3 MUST replay its persisted
     *  restatement and u4 emits no redundant update. */
    const turn4Messages = [
      ...messages.slice(0, 4),
      {
        messageId: 'u3',
        isCreatedByUser: true,
        contextUpdates: prunedReq.turnContextUpdates?.entries,
      },
      { messageId: 'a3', isCreatedByUser: false },
      { messageId: 'u4', isCreatedByUser: true },
    ];
    const turn4Req = request();
    const turn4 = await prepareTurnContext({
      req: turn4Req,
      agent: turnAgent,
      messages: turn4Messages,
      conversationId: 'c1',
      memories: Promise.resolve(undefined),
      maxContextTokens: 400,
      db: { getConvoContextAnchor: jest.fn().mockResolvedValue(ANCHOR) },
    });
    turn4?.ledger.setTokenCounts?.({ 0: 10, 1: 10, 2: 20, 3: 500, 4: 20, 5: 20, 6: 10 });
    const turn4Lines = renderAll(turn4, turn4Messages);
    expect(turn4Lines[4]).toContain(updatedProject);
    expect(turn4Lines[6]).toBeUndefined();
    expect(turn4Req.turnContextUpdates).toEqual({ messageId: 'u4', entries: [] });
  });

  it('marks pin.hasMemoryUpdates when a turn renders memory updates in message history', async () => {
    const req = request();
    const messages = history();
    const prepared = await prepareTurnContext({
      req,
      agent: agent(),
      messages,
      conversationId: 'c1',
      memories: Promise.resolve({ withoutKeys: 'tea: yes' }),
      db: { getConvoContextAnchor: jest.fn().mockResolvedValue(ANCHOR) },
    });
    renderAll(prepared, messages);
    expect(prepared?.pin.hasMemoryUpdates).toBe(true);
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

  it('withholds pinned memory on resume when memory authorization was revoked while paused', async () => {
    const anchor = [...ANCHOR, { key: 'memory', value: 'Likes tea.' }];
    const revoked = await prepareResumedTurnContext({
      req: request(),
      agent: agent(),
      conversationId: 'c1',
      pin: { messageId: null, withheld: [], anchor },
      db: {},
      canUseMemories: jest.fn().mockResolvedValue(false),
    });
    expect(revoked?.block).toBe('Anchored project.');
    expect(revoked?.memoryBlock).toBe('');
    expect(revoked?.memoryTexts).toEqual([]);

    const errored = await prepareResumedTurnContext({
      req: request(),
      agent: agent(),
      conversationId: 'c1',
      pin: { messageId: null, withheld: [], anchor },
      db: {},
      canUseMemories: jest.fn().mockRejectedValue(new Error('role lookup failed')),
    });
    expect(errored?.block).toBe('Anchored project.');
    expect(errored?.memoryTexts).toEqual([]);
  });

  it('refuses resume when checkpointed history carries memory updates and access was revoked, even without anchored memory', async () => {
    await expect(
      prepareResumedTurnContext({
        req: request(),
        agent: agent(),
        conversationId: 'c1',
        pin: { messageId: null, withheld: [], anchor: ANCHOR, hasMemoryUpdates: true },
        db: {},
        canUseMemories: jest.fn().mockResolvedValue(false),
      }),
    ).rejects.toBeInstanceOf(ResumeMemoryAccessError);

    await expect(
      prepareResumedTurnContext({
        req: request(),
        agent: agent(),
        conversationId: 'c1',
        pin: { messageId: null, withheld: [], hasMemoryUpdates: true },
        db: {},
        canUseMemories: jest.fn().mockRejectedValue(new Error('role lookup failed')),
      }),
    ).rejects.toBeInstanceOf(ResumeMemoryAccessError);
    await expect(
      prepareResumedTurnContext({
        req: request({ config: {} }),
        agent: agent(),
        conversationId: 'c1',
        pin: { messageId: null, withheld: [], hasMemoryUpdates: true },
        db: {},
        canUseMemories: jest.fn().mockResolvedValue(false),
      }),
    ).rejects.toBeInstanceOf(ResumeMemoryAccessError);
  });

  it('propagates operational database errors when reading a pinned resume anchor instead of continuing live', async () => {
    const dbError = new Error('mongo timeout');
    await expect(
      resume(
        { messageId: 'a1', withheld: [] },
        { getMessages: jest.fn().mockRejectedValue(dbError) },
      ),
    ).rejects.toThrow('mongo timeout');
    await expect(
      resume(
        { messageId: null, withheld: [] },
        { getConvoContextAnchor: jest.fn().mockRejectedValue(dbError) },
      ),
    ).rejects.toThrow('mongo timeout');
  });

  it('applies the anchor to the agent and returns what is still to store', async () => {
    const resumed = await resume({ messageId: null, withheld: [], anchor: ANCHOR }, {});
    const pending = applyResumedTurnContext(resumed, request());
    expect(resumed?.agent).toMatchObject({ additional_instructions: 'Anchored project.' });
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

  it('keeps the anchor pending while its conversation does not exist and propagates database errors', async () => {
    const pending = { messageId: null, conversationId: 'c1', anchor: ANCHOR };
    expect(await storePendingContextAnchor({ pending, userId: 'user-1', db: db(false) })).toBe(
      pending,
    );
    const failingDb: TurnContextDb = {
      setConvoContextAnchor: jest.fn().mockRejectedValue(new Error('write failed')),
      setMessageContextAnchor: jest.fn().mockResolvedValue(true),
    };
    await expect(
      storePendingContextAnchor({ pending, userId: 'user-1', db: failingDb }),
    ).rejects.toThrow('write failed');
  });
});
