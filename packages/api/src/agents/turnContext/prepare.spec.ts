import { Constants } from 'librechat-data-provider';
import { MemoryAccess, MemoryScope } from 'librechat-data-provider';
import type { TurnContextDb, TurnContextRequest } from './prepare';
import type { TurnContextMessage } from './anchor';
import type { ContextEntry } from './registry';
import {
  scopeRunContext,
  prepareTurnContext,
  applyTurnContextToAgents,
  storePendingContextAnchor,
} from './prepare';
import {
  ResumeMemoryAccessError,
  applyResumedTurnContext,
  prepareResumedTurnContext,
} from './resume';
import { ContextPartKeys, contributeContext } from '../systemParts';
import { createHistoryPrompt } from '../historyPrompt';
import { readConversationAnchor } from './anchor';
import { asTurn } from '../chat/turn.helper';
import * as toolGroupTools from './tools';
import { storeOwned } from './registry';

const inProject = (text: string) => ({ key: 'project', value: storeOwned(text, ['p1']) });
const ANCHOR: ContextEntry[] = [inProject('Anchored project.')];

const history = (extra: Record<string, unknown> = {}) => [
  { messageId: 'u1', isCreatedByUser: true },
  { messageId: 'a1', isCreatedByUser: false },
  { messageId: 'u2', isCreatedByUser: true, ...extra },
];

const request = (overrides: Partial<TurnContextRequest> = {}): TurnContextRequest => ({
  user: { id: 'user-1' },
  chatProjectContext: { projectId: 'p1' },
  ...overrides,
});

const agent = () => ({
  provider: 'openAI',
  contextParts: { project: 'Anchored project.' },
  dynamicToolContextMap: { web_search: '# `web_search` Runtime Context' },
});

const renderAll = (
  prepared: Awaited<ReturnType<typeof prepareTurnContext>>,
  messages: readonly TurnContextMessage[],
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
    const stored = [inProject('Regenerated project.')];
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
    prepared?.ledger.setRetrievedContext?.({ text: 'Passage 7919\n' });
    expect(prepared?.ledger.lines(messages[2], 2)).toContain('Passage 7919');
    expect(req.turnContextUpdates?.entries).toContainEqual({
      key: 'rag',
      value: storeOwned('Passage 7919'),
    });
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
        contextUpdates: [inProject(updatedProject)],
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
      entries: [inProject(updatedProject)],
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

  it('prepares nothing, synchronously and reading no anchor, for a warm actor', () => {
    const getConvoContextAnchor = jest.fn();
    const warm = run(request(), {}, history(), {
      db: { getConvoContextAnchor },
      continuation: 'warm',
    });
    expect(warm).toBeUndefined();
    expect(getConvoContextAnchor).not.toHaveBeenCalled();
  });
});

describe('prepareTurnContext memory', () => {
  const EMPTY = { withKeys: '', withoutKeys: '' };
  const anchored = async ({
    memories,
    inlineTools = false,
    memory_access,
    reader,
  }: {
    memories?: { withKeys?: string; withoutKeys?: string };
    inlineTools?: boolean;
    memory_access?: MemoryAccess;
    reader?: 'key';
  }) => {
    const primary = {
      ...agent(),
      memory_access,
      ...(inlineTools ? { memoryToolsRegistered: true } : {}),
    };
    const prepared = await prepareTurnContext({
      req: { ...request(), ...asTurn({ reader }) },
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

  it('anchors no memory for an agent whose owner chose none', async () => {
    const memories = { withKeys: 'tea: yes', withoutKeys: 'yes' };
    expect(await anchored({ memories })).toContain('yes');
    const none = { memories, memory_access: MemoryAccess.none };
    expect(await anchored(none)).toBeUndefined();
    expect(await anchored({ ...none, inlineTools: true })).toBeUndefined();
  });

  it('anchors no memory for an event of an API key until the owner chooses', async () => {
    const byKey = {
      memories: { withKeys: 'tea: yes', withoutKeys: 'yes' },
      reader: 'key',
    } as const;
    expect(await anchored(byKey)).toBeUndefined();
    expect(await anchored({ ...byKey, memory_access: MemoryAccess.read })).toContain('yes');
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

  it('inspects checkpointed memory updates against the resume memory PII policy even when the anchor is clean', async () => {
    const pii = {
      starterPatterns: [],
      customPatterns: [{ id: 'secret', label: 'secret', regex: 'secret-delta' }],
    };
    const memoryAnchor: ContextEntry[] = [...ANCHOR, { key: 'memory', value: 'harmless' }];
    const req = request({
      config: {
        memory: { agent: { enabled: true, provider: 'openAI', model: 'gpt-4' } },
      },
    });
    const prepared = await prepareTurnContext({
      req,
      agent: agent(),
      messages: [
        { messageId: 'u1', isCreatedByUser: true },
        { messageId: 'a1', isCreatedByUser: false },
        { messageId: 'u2', isCreatedByUser: true },
      ],
      conversationId: 'c1',
      memories: Promise.resolve({ withoutKeys: 'harmless\nsecret-delta' }),
      db: { getConvoContextAnchor: jest.fn().mockResolvedValue(memoryAnchor) },
    });
    prepared?.ledger.lines({ messageId: 'u1', isCreatedByUser: true }, 0);
    prepared?.ledger.lines({ messageId: 'u2', isCreatedByUser: true }, 2);

    expect(prepared?.pin.hasMemoryUpdates).toBe(true);
    expect(prepared?.pin.memoryUpdates?.join('\n')).toContain('secret-delta');

    const stricterReq = {
      ...request(),
      config: { filters: { memories: { pii } } },
    };
    await expect(
      prepareResumedTurnContext({
        req: stricterReq,
        agent: agent(),
        conversationId: 'c1',
        pin: prepared?.pin,
        db: { getConvoContextAnchor: jest.fn().mockResolvedValue(memoryAnchor) },
        canUseMemories: jest.fn().mockResolvedValue(true),
      }),
    ).rejects.toMatchObject({ name: 'ContentFilterError' });

    /** Still enforced when the anchor is gone. */
    await expect(
      prepareResumedTurnContext({
        req: { ...request(), config: { filters: { memories: { pii } } } },
        agent: agent(),
        conversationId: 'c1',
        pin: prepared?.pin,
        db: {},
        canUseMemories: jest.fn().mockResolvedValue(true),
      }),
    ).rejects.toMatchObject({ name: 'ContentFilterError' });
  });

  it('keeps memory out of shared transcript updates when a peer agent uses another memory partition', async () => {
    const primary = {
      id: 'agent-a',
      provider: 'openAI',
      memory_scope: MemoryScope.agent,
      contextParts: {
        [ContextPartKeys.project]: 'Anchored project.',
        [ContextPartKeys.memory]: 'Primary live partition A.',
      },
    };
    const peer = {
      id: 'agent-b',
      provider: 'openAI',
      memory_scope: MemoryScope.agent,
      contextParts: { [ContextPartKeys.memory]: 'Peer live partition B.' },
    };
    const memoryAnchor: ContextEntry[] = [
      ...ANCHOR,
      { key: 'memory', value: 'Anchored partition A.' },
    ];
    const msgs = [
      {
        messageId: 'u1',
        isCreatedByUser: true,
        contextUpdates: [{ key: 'memory', value: '+Old partition A memory.' }],
      },
      { messageId: 'a1', isCreatedByUser: false },
      { messageId: 'u2', isCreatedByUser: true },
    ];
    const req = request({
      config: {
        memory: { agent: { enabled: true, provider: 'openAI', model: 'gpt-4' } },
      },
    });
    const prepared = await prepareTurnContext({
      req,
      agent: primary,
      agents: [peer],
      messages: msgs,
      conversationId: 'c1',
      memories: Promise.resolve({ withoutKeys: 'New partition A memory.' }),
      db: { getConvoContextAnchor: jest.fn().mockResolvedValue(memoryAnchor) },
    });

    expect(prepared?.keepLiveMemory).toBe(true);
    expect(prepared?.sharesMemory(peer)).toBe(false);
    expect(prepared?.pin.keepLiveMemory).toBe(true);
    expect(renderAll(prepared, msgs)).toEqual([undefined, undefined, undefined]);
    expect(req.turnContextUpdates?.entries.some((e) => e.key === ContextPartKeys.memory)).toBe(
      false,
    );

    applyTurnContextToAgents(prepared);
    expect(primary.contextParts[ContextPartKeys.memory]).toBe('Primary live partition A.');
    expect(peer.contextParts[ContextPartKeys.memory]).toBe('Peer live partition B.');
  });

  it('counts deferred stored RAG updates before computing retained history so pruned updates are restated', async () => {
    const memoryAnchor: ContextEntry[] = [...ANCHOR, { key: 'memory', value: 'initial' }];
    const largeRag = 'R'.repeat(600);
    const msgs = [
      { messageId: 'u0', isCreatedByUser: true, text: 'hi' },
      { messageId: 'a0', isCreatedByUser: false, text: 'ok' },
      {
        messageId: 'u1',
        isCreatedByUser: true,
        text: 'save',
        contextUpdates: [{ key: 'memory', value: JSON.stringify({ added: ['Remember Mars'] }) }],
      },
      { messageId: 'a1', isCreatedByUser: false, text: 'saved' },
      {
        messageId: 'u2',
        isCreatedByUser: true,
        text: 'search',
        contextUpdates: [{ key: 'rag', value: storeOwned(largeRag, ['f1']) }],
      },
      { messageId: 'a2', isCreatedByUser: false, text: 'done' },
      { messageId: 'u3', isCreatedByUser: true, text: 'recall' },
    ];
    const req = request({
      config: {
        memory: { agent: { enabled: true, provider: 'openAI', model: 'gpt-4' } },
      },
    });
    const prepared = await prepareTurnContext({
      req,
      agent: { provider: 'openAI', contextParts: { project: 'Anchored project.' } },
      messages: msgs,
      conversationId: 'c1',
      maxContextTokens: 120,
      memories: Promise.resolve({ withoutKeys: 'initial\nRemember Mars' }),
      db: { getConvoContextAnchor: jest.fn().mockResolvedValue(memoryAnchor) },
    });

    const countTokens = (message: { content: string | unknown[] }) =>
      typeof message.content === 'string' ? Math.ceil(message.content.length / 8) : 0;
    const historyPrompt = createHistoryPrompt({
      req: {},
      messages: msgs,
      agents: [],
      encoding: 'o200k_base' as never,
      countTokens: countTokens as never,
    });
    const prompt: Array<{ role: string; content: string }> = [];
    const counts: Record<number, number> = {};
    msgs.forEach((row, i) => {
      const formatted = historyPrompt.format(row, i);
      prompt.push(formatted.message as { role: string; content: string });
      counts[i] = formatted.prompt;
    });

    /** Without counting u2's deferred 600-char RAG update, all base messages fit under 120 tokens.
     *  Counting u2's RAG update before computing retention pushes u1 out of the window so u3 restates it. */
    historyPrompt.complete(prompt, counts, { fileIds: ['f1'] }, prepared?.ledger);
    expect(prompt[6].content).toContain('Remember Mars');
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

  it('leaves the prompt live without a pin', async () => {
    expect(await resume(undefined, {})).toBeUndefined();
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

describe('turnContext tool groups integration (#19022)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const mcpDef = (tool: string, server: string) => ({
    name: `${tool}${Constants.mcp_delimiter}${server}`,
    serverName: server,
    description: `${tool} on ${server}`,
    parameters: { type: 'object' as const, properties: { q: { type: 'string' as const } } },
  });

  it('keeps tools and MCP instructions stable across mid-chat toggles, enforces live access, and re-anchors on hidden or removed servers', async () => {
    jest.spyOn(toolGroupTools, 'hasSdkToolDispatcher').mockReturnValue(true);
    const alpha = mcpDef('search', 'alpha');
    const beta = mcpDef('fetch', 'beta');
    const instructionsByServer: Record<string, string> = {
      alpha: 'Alpha server rules.',
      beta: 'Beta server rules.',
    };
    const readers = {
      getServerInstructions: jest.fn(async (servers: string[]) =>
        Object.fromEntries(
          servers.filter((s) => s in instructionsByServer).map((s) => [s, instructionsByServer[s]]),
        ),
      ),
      getHiddenServers: jest.fn(async () => new Set<string>()),
      getAccessibleServers: jest.fn(async () => new Set<string>(['alpha', 'beta'])),
    };

    // Turn 1: anchor alpha
    const agent1: Record<string, unknown> = {
      id: 'ephemeral',
      provider: 'anthropic',
      model_parameters: { promptCache: true },
      instructions: 'Base.',
      toolDefinitions: [alpha],
      toolRegistry: new Map([[alpha.name, alpha]]),
    };
    const m1 = { messageId: 'u1', isCreatedByUser: true };
    const ctx1 = await prepareTurnContext({
      req: request({ resolvedConversation: { contextAnchor: null } }),
      agent: agent1 as never,
      messages: [m1],
      memories: Promise.resolve(undefined),
      readers,
      conversationId: 'c1',
      db: {},
    });
    expect(ctx1).toBeDefined();
    ctx1!.ledger.lines(m1, 0);
    expect(scopeRunContext(ctx1, agent1 as never, {}).mcpServers).toEqual([]);
    applyTurnContextToAgents(ctx1);
    const conversationAnchor = ctx1!.pending!.anchor;
    expect(agent1.instructions).toContain('Alpha server rules.');
    expect(agent1.toolDispatch).toBe(true);

    // Turn 2: disable alpha (still accessible), enable beta
    const agent2: Record<string, unknown> = {
      id: 'ephemeral',
      provider: 'anthropic',
      model_parameters: { promptCache: true },
      instructions: 'Base.',
      toolDefinitions: [beta],
      toolRegistry: new Map([[beta.name, beta]]),
    };
    const m2 = { messageId: 'u2', isCreatedByUser: true };
    const ctx2 = await prepareTurnContext({
      req: request({ resolvedConversation: { contextAnchor: conversationAnchor } }),
      agent: agent2 as never,
      messages: [m1, { messageId: 'a1', isCreatedByUser: false }, m2],
      memories: Promise.resolve(undefined),
      readers,
      conversationId: 'c1',
      db: {},
    });
    const updateLines = ctx2!.ledger.lines(m2, 2) ?? [];
    applyTurnContextToAgents(ctx2);

    expect(ctx2!.plan.reset).toBeUndefined();
    expect(agent2.instructions).toContain('Alpha server rules.');
    expect(agent2.instructions).not.toContain('Beta server rules.');
    expect(
      (agent2.toolDefinitions as Array<{ name: string; disabled?: unknown }>).find(
        (d) => d.name === alpha.name,
      )?.disabled,
    ).toEqual({ reason: 'switched off' });
    expect(
      (agent2.toolDefinitions as Array<{ name: string; defer_loading?: boolean }>).find(
        (d) => d.name === beta.name,
      )?.defer_loading,
    ).toBe(true);
    expect(updateLines.join('\n')).toContain('call_tool');
    expect(updateLines.join('\n')).toContain('Beta server rules.');
    expect(toolGroupTools.getToolDispatch(agent2 as never)?.canDispatch?.(beta.name)).toBe(true);
    expect(toolGroupTools.getToolDispatch(agent2 as never)?.canDispatch?.(alpha.name)).toBe(false);

    // Turn 3: alpha removed / access revoked -> re-anchors segment and drops alpha
    readers.getAccessibleServers.mockResolvedValueOnce(new Set(['beta']));
    const agent3: Record<string, unknown> = {
      id: 'ephemeral',
      provider: 'anthropic',
      model_parameters: { promptCache: true },
      instructions: 'Base.',
      toolDefinitions: [],
      toolRegistry: new Map(),
    };
    const m3 = { messageId: 'u3', isCreatedByUser: true };
    const ctx3 = await prepareTurnContext({
      req: request({ resolvedConversation: { contextAnchor: conversationAnchor } }),
      agent: agent3 as never,
      messages: [
        m1,
        { messageId: 'a1', isCreatedByUser: false },
        { ...m2, contextUpdates: ctx2!.plan.currentEntries },
        { messageId: 'a2', isCreatedByUser: false },
        m3,
      ],
      memories: Promise.resolve(undefined),
      readers,
      conversationId: 'c1',
      db: {},
    });
    ctx3!.ledger.lines(m3, 4);
    applyTurnContextToAgents(ctx3);

    expect(ctx3!.plan.reset).toEqual(['mcp_hidden']);
    expect(ctx3!.pending?.messageId).toBe('u3');
    expect(agent3.instructions).not.toContain('Alpha server rules.');
    expect(agent3.toolDefinitions).toEqual([]);
    expect(toolGroupTools.getToolDispatch(agent3 as never)).toBeUndefined();
  });

  it('keeps the pin while answering a hidden question and resets only on the next message', async () => {
    const name = 'ask_user_question';
    const ask = {
      name,
      description: 'Ask',
      parameters: { type: 'object' as const, properties: {} },
    };
    const collected = await toolGroupTools.collectToolGroups({ agent: { toolDefinitions: [ask] } });
    const anchor = [...collected.groups].map(([key, { value }]) => ({ key, value }));
    const config = { filteredTools: [name] };
    const primary = {
      id: 'agent',
      provider: 'anthropic',
      model_parameters: { promptCache: true },
      selectedToolNames: [name],
      toolDefinitions: [],
      toolRegistry: new Map(),
    };
    const readers = { getHiddenServers: async () => new Set<string>() };
    const common = { agent: primary as never, conversationId: 'c1', db: {}, readers };
    const req = request({ config });
    const resumed = await prepareResumedTurnContext({
      ...common,
      req,
      pin: { messageId: null, withheld: [], anchor, dispatch: true },
    });
    expect(applyResumedTurnContext(resumed, req)?.anchor).toEqual(anchor);
    const next = await prepareTurnContext({
      ...common,
      req: request({ config, resolvedConversation: { contextAnchor: anchor } }),
      messages: history(),
      memories: Promise.resolve(undefined),
    });
    expect(next?.plan.reset).toEqual(['tools']);
    expect(
      toolGroupTools.findToolResets(
        next!.plan.anchor,
        await toolGroupTools.collectToolGroups({
          agent: primary,
          adminToolFilter: config,
        }),
      ),
    ).toEqual([]);
  });

  it('re-plans anchored tools and enforces live access on HITL resume', async () => {
    jest.spyOn(toolGroupTools, 'hasSdkToolDispatcher').mockReturnValue(true);
    const alpha = mcpDef('search', 'alpha');
    const collected = await toolGroupTools.collectToolGroups({
      agent: { toolDefinitions: [alpha] },
      getInstructions: async () => ({ alpha: 'Alpha rules.' }),
    });
    const anchor = [...collected.groups.entries()].map(([key, { value }]) => ({ key, value }));
    const agent: Record<string, unknown> = {
      id: 'ephemeral',
      instructions: 'Base.',
      toolDefinitions: [],
      toolRegistry: new Map(),
      accessibleMcpServerNames: ['alpha'],
    };
    const resumed = await prepareResumedTurnContext({
      req: request(),
      agent: agent as never,
      conversationId: 'c1',
      pin: { messageId: null, withheld: [], anchor, dispatch: true },
      db: {},
      readers: { getHiddenServers: async () => new Set() },
    });
    applyResumedTurnContext(resumed, request());
    expect(
      (agent.toolDefinitions as Array<{ name: string; disabled?: unknown }>).find(
        (d) => d.name === alpha.name,
      )?.disabled,
    ).toEqual({ reason: 'switched off' });
    expect(agent.instructions).toContain('Alpha rules.');
  });

  it('skips tool groups cleanly when installed @librechat/agents has no dispatcher', async () => {
    jest.spyOn(toolGroupTools, 'hasSdkToolDispatcher').mockReturnValue(false);
    const alpha = mcpDef('search', 'alpha');
    const agent: Record<string, unknown> = {
      id: 'ephemeral',
      instructions: 'Base.',
      toolDefinitions: [alpha],
      toolRegistry: new Map([[alpha.name, alpha]]),
    };
    const m1 = { messageId: 'u1', isCreatedByUser: true };
    const ctx = await prepareTurnContext({
      req: request({ resolvedConversation: { contextAnchor: null } }),
      agent: agent as never,
      messages: [m1],
      memories: Promise.resolve(undefined),
      conversationId: 'c1',
      db: {},
    });
    ctx!.ledger.lines(m1, 0);
    expect(ctx!.tools()).toBeUndefined();
    expect(scopeRunContext(ctx, agent as never, {}).mcpServers).toBeUndefined();
  });

  it('hydrates full MCP access when agent.accessibleMcpServerNames only lists YAML servers, and reannounces schemas after window pruning', async () => {
    jest.spyOn(toolGroupTools, 'hasSdkToolDispatcher').mockReturnValue(true);
    const dbServer = mcpDef('query', 'db_srv');
    const lateServer = mcpDef('fetch', 'late_srv');

    const agent1: Record<string, unknown> = {
      id: 'ephemeral',
      instructions: 'Base.',
      toolDefinitions: [dbServer],
      toolRegistry: new Map([[dbServer.name, dbServer]]),
    };
    const m1 = { messageId: 'u1', isCreatedByUser: true, createdAt: '2026-03-09T10:00:00Z' };
    const ctx1 = await prepareTurnContext({
      req: request(),
      agent: agent1 as never,
      messages: [m1],
      memories: Promise.resolve(undefined),
      readers: {
        getServerInstructions: async (servers): Promise<Record<string, string>> =>
          servers.includes('db_srv') ? { db_srv: 'DB server rules.' } : {},
        getHiddenServers: async () => new Set(),
      },
      conversationId: 'c_prune',
      db: {},
    });
    const conversationAnchor = ctx1!.plan.anchor;

    // Turn 2: db_srv switched off while agent.accessibleMcpServerNames only has a YAML-only subset;
    // late_srv is enabled mid-segment and announced with full schema.
    const getAccessibleServers = jest.fn(async () => new Set(['yaml_only', 'db_srv', 'late_srv']));
    const agent2: Record<string, unknown> = {
      id: 'ephemeral',
      instructions: 'Base.',
      toolDefinitions: [lateServer],
      toolRegistry: new Map([[lateServer.name, lateServer]]),
      accessibleMcpServerNames: ['yaml_only'],
    };
    const m2 = { messageId: 'u2', isCreatedByUser: true, createdAt: '2026-03-09T10:01:00Z' };
    const ctx2 = await prepareTurnContext({
      req: request({ resolvedConversation: { contextAnchor: conversationAnchor } }),
      agent: agent2 as never,
      messages: [m1, { messageId: 'a1', isCreatedByUser: false }, m2],
      memories: Promise.resolve(undefined),
      readers: {
        getServerInstructions: async (servers): Promise<Record<string, string>> =>
          servers.includes('late_srv') ? { late_srv: 'Late server rules.' } : {},
        getHiddenServers: async () => new Set(),
        getAccessibleServers,
      },
      conversationId: 'c_prune',
      db: {},
    });
    ctx2!.ledger.lines(m1, 0);
    const turn2Lines = ctx2!.ledger.lines(m2, 2);

    // Must hydrate full registry access (including db_srv) and keep segment stable without mcp_hidden reset.
    expect(getAccessibleServers).toHaveBeenCalledTimes(1);
    expect(ctx2!.plan.reset).toBeUndefined();
    expect(turn2Lines?.join('\n')).toContain('call_tool');
    expect(turn2Lines?.join('\n')).toContain(lateServer.name);

    // Turn 3: Turn 2's announcement is pruned out of the retained context window (setRetainedFrom(4)).
    // Turn 3 must re-emit the full tool schema and call_tool instructions, not just "available again".
    const agent3: Record<string, unknown> = {
      id: 'ephemeral',
      instructions: 'Base.',
      toolDefinitions: [lateServer],
      toolRegistry: new Map([[lateServer.name, lateServer]]),
    };
    const m3 = { messageId: 'u3', isCreatedByUser: true, createdAt: '2026-03-09T10:02:00Z' };
    const m2Stored = { ...m2, contextUpdates: ctx2!.plan.currentEntries };
    const ctx3 = await prepareTurnContext({
      req: request({ resolvedConversation: { contextAnchor: conversationAnchor } }),
      agent: agent3 as never,
      messages: [
        m1,
        { messageId: 'a1', isCreatedByUser: false },
        m2Stored,
        { messageId: 'a2', isCreatedByUser: false },
        m3,
      ],
      memories: Promise.resolve(undefined),
      readers: {
        getServerInstructions: async (servers): Promise<Record<string, string>> =>
          servers.includes('late_srv') ? { late_srv: 'Late server rules.' } : {},
        getHiddenServers: async () => new Set(),
        getAccessibleServers,
      },
      conversationId: 'c_prune',
      db: {},
    });
    ctx3!.plan.setRetainedFrom(4);
    ctx3!.ledger.lines(m1, 0);
    ctx3!.ledger.lines(m2Stored as never, 2);
    const turn3Lines = ctx3!.ledger.lines(m3, 4);
    const joined = turn3Lines?.join('\n') ?? '';
    expect(joined).toContain('call_tool');
    expect(joined).toContain(lateServer.name);
    expect(joined).toContain('Late server rules.');
    expect(joined).not.toContain('available again');
  });

  it('preserves live MCP instructions in scopeRunContext for deferred-only servers outside the tool plan', async () => {
    jest.spyOn(toolGroupTools, 'hasSdkToolDispatcher').mockReturnValue(true);
    const alpha = mcpDef('search', 'alpha');
    const deferredOnly = { ...mcpDef('lookup', 'deferred_srv'), defer_loading: true };
    const agentObj: Record<string, unknown> = {
      id: 'ephemeral',
      provider: 'anthropic',
      instructions: 'Base.',
      toolDefinitions: [alpha, deferredOnly],
      toolRegistry: new Map([
        [alpha.name, alpha],
        [deferredOnly.name, deferredOnly],
      ]),
    };
    const m1 = { messageId: 'u1', isCreatedByUser: true };
    const ctx = await prepareTurnContext({
      req: request({ resolvedConversation: { contextAnchor: null } }),
      agent: agentObj as never,
      messages: [m1],
      memories: Promise.resolve(undefined),
      readers: {
        getServerInstructions: async () => ({ alpha: 'Alpha rules.' }),
        getHiddenServers: async () => new Set(),
      },
      conversationId: 'c_scope',
      db: {},
    });
    ctx!.ledger.lines(m1, 0);
    expect(scopeRunContext(ctx, agentObj as never, {}).mcpServers).toEqual(['deferred_srv']);
    expect(
      scopeRunContext(ctx, agentObj as never, { mcpServers: ['alpha', 'deferred_srv'] }).mcpServers,
    ).toEqual(['deferred_srv']);
  });

  it('restores reusedUserMessage.contextAnchor when regenerating a user message that opened a reset segment', async () => {
    const oldAnchor: ContextEntry[] = [inProject('Old segment project.')];
    const resetAnchor: ContextEntry[] = [inProject('Reset segment project.')];
    const msgs = [
      { messageId: 'u1', isCreatedByUser: true },
      { messageId: 'a1', isCreatedByUser: false },
      { messageId: 'u2', isCreatedByUser: true },
    ];
    const regenerated = await prepareTurnContext({
      req: request({ resolvedConversation: { contextAnchor: oldAnchor } }),
      agent: agent(),
      messages: msgs,
      opts: { isRegenerate: true },
      reusedUserMessage: { id: 'u2', contextUpdates: [], contextAnchor: resetAnchor },
      conversationId: 'c_regen',
      memories: Promise.resolve(undefined),
      db: {},
    });
    expect(regenerated?.plan.block).toBe('Reset segment project.');
    expect(regenerated?.plan.segment.carrier).toBe(2);
    expect(regenerated?.pin.messageId).toBe('u2');
  });

  it('preserves live tools untouched when resuming a legacy context pin with no tool groups or dispatch flag', async () => {
    jest.spyOn(toolGroupTools, 'hasSdkToolDispatcher').mockReturnValue(true);
    const alpha = mcpDef('search', 'alpha');
    const liveAgent: Record<string, unknown> = {
      id: 'ephemeral',
      provider: 'anthropic',
      instructions: 'Base.',
      toolDefinitions: [alpha],
      toolRegistry: new Map([[alpha.name, alpha]]),
    };
    const resumed = await prepareResumedTurnContext({
      req: request(),
      agent: liveAgent as never,
      conversationId: 'c_legacy',
      pin: { messageId: null, withheld: [], anchor: ANCHOR },
      db: {},
      readers: {
        getServerInstructions: async () => ({ alpha: 'Alpha rules.' }),
        getHiddenServers: async () => new Set(),
      },
    });
    expect(resumed).toBeDefined();
    expect(resumed?.tools?.()).toBeUndefined();
    applyResumedTurnContext(resumed, request());
    expect(
      (liveAgent.toolDefinitions as Array<{ name: string; defer_loading?: boolean }>)[0]
        .defer_loading,
    ).toBeUndefined();
    expect(liveAgent.toolDispatch).toBeUndefined();
  });

  it('counts current-turn tool-group announcements in previewLines so earlier mid-segment tools pushed out of the window are restated', async () => {
    jest.spyOn(toolGroupTools, 'hasSdkToolDispatcher').mockReturnValue(true);
    const alpha = mcpDef('search', 'alpha');
    const beta = mcpDef('fetch', 'beta');
    const hugeGamma = {
      ...mcpDef('analyze', 'gamma'),
      description: 'G'.repeat(800),
    };

    const agent1: Record<string, unknown> = {
      id: 'ephemeral',
      provider: 'anthropic',
      instructions: 'Base.',
      toolDefinitions: [alpha],
      toolRegistry: new Map([[alpha.name, alpha]]),
    };
    const m1 = { messageId: 'u1', isCreatedByUser: true, text: 'start' };
    const ctx1 = await prepareTurnContext({
      req: request({ resolvedConversation: { contextAnchor: null } }),
      agent: agent1 as never,
      messages: [m1],
      memories: Promise.resolve(undefined),
      readers: { getServerInstructions: async () => ({}), getHiddenServers: async () => new Set() },
      conversationId: 'c_window',
      db: {},
    });
    const conversationAnchor = ctx1!.plan.anchor;

    const agent2: Record<string, unknown> = {
      id: 'ephemeral',
      provider: 'anthropic',
      instructions: 'Base.',
      toolDefinitions: [alpha, beta],
      toolRegistry: new Map([
        [alpha.name, alpha],
        [beta.name, beta],
      ]),
    };
    const m2 = { messageId: 'u2', isCreatedByUser: true, text: 'enable beta' };
    const ctx2 = await prepareTurnContext({
      req: request({ resolvedConversation: { contextAnchor: conversationAnchor } }),
      agent: agent2 as never,
      messages: [m1, { messageId: 'a1', isCreatedByUser: false, text: 'ok' }, m2],
      memories: Promise.resolve(undefined),
      readers: { getServerInstructions: async () => ({}), getHiddenServers: async () => new Set() },
      conversationId: 'c_window',
      db: {},
    });
    ctx2!.ledger.lines(m1, 0);
    ctx2!.ledger.lines(m2, 2);

    const m2Stored = { ...m2, contextUpdates: ctx2!.plan.currentEntries };
    const m3 = { messageId: 'u3', isCreatedByUser: true, text: 'enable gamma' };
    const turn3Msgs = [
      m1,
      { messageId: 'a1', isCreatedByUser: false, text: 'ok' },
      m2Stored,
      { messageId: 'a2', isCreatedByUser: false, text: 'ok' },
      m3,
    ];
    const agent3: Record<string, unknown> = {
      id: 'ephemeral',
      provider: 'anthropic',
      instructions: 'Base.',
      toolDefinitions: [alpha, beta, hugeGamma],
      toolRegistry: new Map([
        [alpha.name, alpha],
        [beta.name, beta],
        [hugeGamma.name, hugeGamma],
      ]),
    };
    const ctx3 = await prepareTurnContext({
      req: request({ resolvedConversation: { contextAnchor: conversationAnchor } }),
      agent: agent3 as never,
      messages: turn3Msgs,
      memories: Promise.resolve(undefined),
      maxContextTokens: 170,
      readers: { getServerInstructions: async () => ({}), getHiddenServers: async () => new Set() },
      conversationId: 'c_window',
      db: {},
    });

    const countTokens = (message: { content: string | unknown[] }) =>
      typeof message.content === 'string' ? Math.ceil(message.content.length / 8) : 0;
    const historyPrompt = createHistoryPrompt({
      req: {},
      messages: turn3Msgs,
      agents: [],
      encoding: 'o200k_base' as never,
      countTokens: countTokens as never,
    });
    const prompt: Array<{ role: string; content: string }> = [];
    const counts: Record<number, number> = {};
    turn3Msgs.forEach((row, i) => {
      const formatted = historyPrompt.format(row, i);
      prompt.push(formatted.message as { role: string; content: string });
      counts[i] = formatted.prompt;
    });

    /** Previewing hugeGamma's current-turn announcement accounts for its token cost before
     *  computing retention, pushing u2 (beta's announcement) out so u3 restates beta too. */
    historyPrompt.complete(prompt, counts, undefined, ctx3?.ledger);
    expect(prompt[4].content).toContain(hugeGamma.name);
    expect(prompt[4].content).toContain(beta.name);
    expect(prompt[4].content).toContain('call_tool');
  });

  it('preserves live tools when regenerating a legacy anchored turn with no tool groups', async () => {
    jest.spyOn(toolGroupTools, 'hasSdkToolDispatcher').mockReturnValue(true);
    const alpha = mcpDef('search', 'alpha');
    const liveAgent: Record<string, unknown> = {
      id: 'ephemeral',
      provider: 'anthropic',
      instructions: 'Base.',
      contextParts: { project: 'Anchored project.' },
      toolDefinitions: [alpha],
      toolRegistry: new Map([[alpha.name, alpha]]),
    };
    const msgs = [{ messageId: 'u1', isCreatedByUser: true }];
    const regenerated = await prepareTurnContext({
      req: request({ resolvedConversation: { contextAnchor: ANCHOR } }),
      agent: liveAgent as never,
      messages: msgs,
      opts: { isRegenerate: true },
      reusedUserMessage: { id: 'u1', contextUpdates: [] },
      memories: Promise.resolve(undefined),
      readers: {
        getServerInstructions: async () => ({ alpha: 'Alpha rules.' }),
        getHiddenServers: async () => new Set(),
      },
      conversationId: 'c_legacy_regen',
      db: {},
    });
    expect(regenerated).toBeDefined();
    regenerated!.ledger.lines(msgs[0], 0);
    expect(regenerated!.tools()).toBeUndefined();
    applyTurnContextToAgents(regenerated);
    expect(
      (liveAgent.toolDefinitions as Array<{ name: string; defer_loading?: boolean }>)[0]
        .defer_loading,
    ).toBeUndefined();
    expect(liveAgent.toolDispatch).toBeUndefined();
  });

  it.each(['getServerInstructions', 'getHiddenServers'])(
    'answers with the loaded tools when %s fails, and says nothing of what it could not read',
    async (broken) => {
      jest.spyOn(toolGroupTools, 'hasSdkToolDispatcher').mockReturnValue(true);
      const [alpha, beta, gamma] = ['alpha', 'beta', 'gamma'].map((name) => mcpDef('find', name));
      const readers = {
        getServerInstructions: async () => ({ alpha: 'Alpha rules.', beta: 'Beta rules.' }),
        getHiddenServers: async () => new Set<string>(),
      };
      const down = {
        ...readers,
        [broken]: async () => Promise.reject(new Error('registry timed out')),
      };
      const turn = async (
        messages: ReturnType<typeof history>,
        contextAnchor: ContextEntry[] | null,
        tools: ReturnType<typeof mcpDef>[],
        from: typeof readers,
      ) => {
        const agent = {
          id: 'ephemeral',
          provider: 'anthropic',
          instructions: 'Base.',
          toolDefinitions: tools,
          toolRegistry: new Map(tools.map((tool) => [tool.name, tool])),
        };
        const context = await prepareTurnContext({
          req: request({ resolvedConversation: { contextAnchor } }),
          agent: agent as never,
          messages,
          memories: Promise.resolve(undefined),
          readers: from,
          conversationId: 'c1',
          db: {},
        });
        const told = renderAll(context, messages);
        applyTurnContextToAgents(context);
        return { agent, context, told, stored: context?.plan.currentEntries };
      };
      const [u1, a1, u2] = history();
      const first = await turn([u1], null, [alpha], readers);
      const start = first.context!.pending!.anchor as ContextEntry[];
      const second = await turn([u1, a1, u2], start, [alpha, beta], readers);
      expect(second.told[2]).toContain('Beta rules.');

      /** Both servers may have been hidden since: neither is loaded, and neither is told of. */
      const sent = { ...u2, contextUpdates: second.stored };
      const later = [u1, a1, sent, { ...a1, messageId: 'a2' }, { ...u2, messageId: 'u3' }];
      const unread = await turn(later, start, [gamma], down);
      expect(unread.agent).toMatchObject({ instructions: 'Base.', toolDefinitions: [gamma] });
      expect(unread.told.filter(Boolean)).toEqual([]);
      expect(unread.stored).toEqual([]);
      expect(unread.context?.pending).toBeUndefined();

      const fresh = await turn([u1], null, [alpha], down);
      expect(fresh.agent.toolDefinitions).toEqual([alpha]);
      const made = fresh.context!.pending!.anchor as ContextEntry[];
      const next = await turn([u1, a1, u2], made, [alpha], readers);
      expect(next.context?.plan.reset).toEqual(['tools_unread']);
      expect(next.context?.pending).toMatchObject({
        messageId: 'u2',
        anchor: expect.arrayContaining(start),
      });
      expect(next.context?.pending?.anchor).toHaveLength(start.length);
      expect(next.agent.instructions).toContain('Alpha rules.');
    },
  );

  describe('a server that was added in the middle of a chat', () => {
    const [alpha, beta] = ['alpha', 'beta'].map((name) => mcpDef('find', name));
    const [u1, a1, u2] = history();
    const readers = {
      getServerInstructions: async () => ({ alpha: 'Alpha rules.', beta: 'Beta rules.' }),
      getHiddenServers: async () => new Set<string>(),
      getAccessibleServers: async () => new Set(['alpha', 'beta']),
    };
    const failing = async () => Promise.reject(new Error('registry timed out'));
    const turn = async (
      messages: ReturnType<typeof history>,
      contextAnchor: ContextEntry[] | null,
      tools: ReturnType<typeof mcpDef>[],
      from: typeof readers,
      opts = {},
    ) => {
      const agent = {
        id: 'ephemeral',
        provider: 'anthropic',
        instructions: 'Base.',
        toolDefinitions: tools,
        toolRegistry: new Map(tools.map((tool) => [tool.name, tool])),
      };
      const context = await prepareTurnContext({
        req: request({ resolvedConversation: { contextAnchor } }),
        agent: agent as never,
        messages,
        opts,
        memories: Promise.resolve(undefined),
        readers: from,
        conversationId: 'c1',
        db: {},
      });
      const told = renderAll(context, messages);
      applyTurnContextToAgents(context);
      return { agent, context, told, stored: context?.plan.currentEntries };
    };
    /** A chat that starts with alpha and gets beta with its second message. */
    const begin = async () => {
      jest.spyOn(toolGroupTools, 'hasSdkToolDispatcher').mockReturnValue(true);
      const first = await turn([u1], null, [alpha], readers);
      const start = first.context!.pending!.anchor as ContextEntry[];
      const second = await turn([u1, a1, u2], start, [alpha, beta], readers);
      expect(second.told[2]).toContain('Beta rules.');
      const sent = { ...u2, contextUpdates: second.stored };
      const later = [u1, a1, sent, { ...a1, messageId: 'a2' }, { ...u2, messageId: 'u3' }];
      return { start, later, second, pin: JSON.parse(JSON.stringify(second.context?.pin)) };
    };

    it.each([
      ['hidden', { getHiddenServers: async () => new Set(['beta']) }],
      ['revoked', { getAccessibleServers: async () => new Set(['alpha']) }],
    ])('is no longer told of once it is %s, until the person gets it back', async (_, change) => {
      const { start, later, second } = await begin();
      const without = { ...readers, ...change };
      for (const opts of [{}, { isRegenerate: true }]) {
        const gone = await turn(later, start, [alpha], without, opts);
        expect(gone.told.filter(Boolean)).toEqual([]);
        expect(gone.stored).toEqual([]);
        expect(gone.context?.pending).toBeUndefined();
        expect(gone.agent.instructions).toContain('Alpha rules.');
        expect(JSON.stringify(gone.agent)).not.toContain('beta');
      }
      const back = await turn(later, start, [alpha, beta], readers);
      expect(back.told).toEqual([undefined, undefined, second.told[2], undefined, undefined]);
    });

    it('is still told of when the person only switched it off', async () => {
      const { start, later, second } = await begin();
      const off = await turn(later, start, [alpha], readers);
      expect(off.told[2]).toBe(second.told[2]);
      expect(off.told[4]).toBe(
        'Tools of MCP server `beta` were switched off; calls to them will fail.',
      );
    });

    it.each([
      ['started with', [] as ReturnType<typeof mcpDef>[]],
      ['got later', [alpha]],
    ])(
      'does not count as allowed when access to one the chat %s cannot be read',
      async (_, loaded) => {
        const { start, later } = await begin();
        const from = { ...readers, getAccessibleServers: failing };
        const unread = await turn(later, start, loaded, from);
        expect(unread.agent).toMatchObject({ instructions: 'Base.', toolDefinitions: loaded });
        expect(unread.told.filter(Boolean)).toEqual([]);
        expect(unread.stored).toEqual([]);
        expect(unread.context?.pending).toBeUndefined();
      },
    );

    describe('and a run that was paused since', () => {
      const failures = [
        ['access', { getAccessibleServers: failing }],
        ['hidden servers', { getHiddenServers: failing }],
      ] as const;
      const resume = async (from: Partial<typeof readers>, pinned = {}, stored = true) => {
        const { start, pin } = await begin();
        return prepareResumedTurnContext({
          req: request({ resolvedConversation: { contextAnchor: stored ? start : null } }),
          agent: { id: 'ephemeral', instructions: 'Base.', toolDefinitions: [alpha] } as never,
          conversationId: 'c1',
          pin: { ...pin, ...pinned },
          db: {},
          readers: { ...readers, ...from },
        });
      };

      it('goes on while the person may use it, and ends once it is hidden', async () => {
        await expect(resume({})).resolves.toBeDefined();
        await expect(resume({ getHiddenServers: async () => new Set(['beta']) })).rejects.toThrow(
          'revoked while it was paused',
        );
      });

      it.each(failures)(
        'ends with a request to try again when %s cannot be read',
        async (_, from) => {
          const refusal = { code: 'AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE', status: 503 };
          await expect(resume(from)).rejects.toMatchObject(refusal);
          await expect(resume(from, {}, false)).rejects.toMatchObject(refusal);
        },
      );

      it.each(failures)(
        'goes on without it in its messages when %s cannot be read',
        async (_, from) => {
          const own = { key: 'tool:agent:calculator', value: JSON.stringify({ tools: [] }) };
          const off = { key: 'tool:mcp:beta', value: null };
          for (const updates of [undefined, [own, off]]) {
            await expect(resume(from, { updates })).resolves.toBeDefined();
          }
        },
      );
    });
  });

  it('sends earlier messages with their passages as before, in the order the chat builds them', async () => {
    const messages: TurnContextMessage[] = [];
    let contextAnchor: readonly ContextEntry[] | null = null;
    let before: string[] = [];
    for (const n of [1, 2, 3]) {
      const sent = { messageId: `u${n}`, isCreatedByUser: true, text: `Question ${n}` };
      const rows = [...messages, sent];
      const req = request({ resolvedConversation: { contextAnchor } });
      const shared = { req, messages: rows, agents: [] };
      const count = () => 5;
      const history = createHistoryPrompt({
        ...shared,
        encoding: 'o200k_base',
        countTokens: count,
      } as never);
      const prompt = rows.map((row, i) => history.format(row as never, i).message);
      const context = await prepareTurnContext({
        req,
        agent: agent(),
        messages: rows,
        conversationId: 'c1',
        memories: Promise.resolve(undefined),
        deferCurrent: true,
        db: {},
      });
      history.complete(prompt, {}, { text: `Passage ${n}`, fileIds: [`f${n}`] }, context?.ledger);
      const told = prompt.map(({ content }) => String(content));
      expect(told.slice(0, before.length)).toEqual(before);
      expect(told[told.length - 1]).toContain(`Passage ${n}`);
      contextAnchor ??= context!.pending!.anchor;
      messages.push(
        {
          ...sent,
          files: [{ file_id: `f${n}` }],
          contextUpdates: req.turnContextUpdates?.entries,
        } as TurnContextMessage,
        {
          messageId: `a${n}`,
          isCreatedByUser: false,
          text: 'Answer',
        } as TurnContextMessage,
      );
      before = told;
    }
  });

  describe('the list of deferred tools', () => {
    const defer = <T extends object>(tool: T) => ({ ...tool, defer_loading: true as const });
    const [find, make] = [mcpDef('find', 'docs'), mcpDef('make', 'docs')].map(defer);
    const post = defer({ ...mcpDef('post', 'mail'), parameters: undefined });
    const plan = defer({ name: 'plan_day', description: 'Plans' });
    const search = { name: 'tool_search', description: 'Searches.' };
    const LIST = 'Deferred tools (search to load, … = has parameters):\n';

    const ALL = [find, make, post, plan].map(({ name }) => name);
    const setup = (tools: { name: string }[], selectedToolNames = ALL) => ({
      id: 'a',
      provider: 'anthropic',
      toolDefinitions: [search, ...tools],
      toolRegistry: new Map([search, ...tools].map((tool) => [tool.name, tool])),
      selectedToolNames,
    });
    const describeSearch = (tools?: { name: string; description?: string }[]) =>
      tools?.find(({ name }) => name === search.name)?.description;
    /** A chat whose turns store what the server stores. */
    const startChat = (contextAnchor: ContextEntry[] | null = null) => {
      const rows: TurnContextMessage[] = [];
      const access = {
        hidden: new Set<string>(),
        servers: new Set(['docs', 'mail']),
        selected: ALL,
      };
      const readers = {
        getHiddenServers: async () => access.hidden,
        getAccessibleServers: jest.fn(async () => access.servers),
      };
      const send = async (...tools: { name: string }[]) => {
        jest.spyOn(toolGroupTools, 'hasSdkToolDispatcher').mockReturnValue(true);
        const sent: TurnContextMessage = { messageId: `u${rows.length}`, isCreatedByUser: true };
        const agent = setup(tools, access.selected);
        const req = request({ resolvedConversation: { contextAnchor } });
        const messages = [...rows, sent];
        const context = await prepareTurnContext({
          req,
          agent: agent as never,
          messages,
          memories: Promise.resolve(undefined),
          readers,
          conversationId: 'c1',
          db: {},
        });
        const told = renderAll(context, messages).filter(Boolean).join('\n');
        applyTurnContextToAgents(context);
        const { pending, plan: turnPlan } = context!;
        if (pending?.messageId === null) contextAnchor = pending.anchor as ContextEntry[];
        rows.push(
          {
            ...sent,
            contextUpdates: req.turnContextUpdates?.entries,
            ...(pending?.messageId != null && { contextAnchor: pending.anchor }),
          },
          { messageId: `a${rows.length}`, isCreatedByUser: false },
        );
        return { start: describeSearch(agent.toolDefinitions), told, reset: turnPlan.reset };
      };
      return { send, access, readers, anchor: () => contextAnchor };
    };

    it('stays as it was sent, and tells what is new or away in a note', async () => {
      const { send, readers } = startChat();
      const first = await send(find, post, plan);
      expect(first).toEqual({
        start: `Searches.\n\n${LIST}docs: find(…)\nmail: post\nother: plan_day`,
        told: '',
        reset: undefined,
      });
      expect(await send(find, post, plan)).toEqual(first);
      expect(readers.getAccessibleServers).not.toHaveBeenCalled();

      const added = await send(find, make, post, plan);
      const more = `Deferred tools of \`docs\` changed.\n${LIST}docs: find(…), make(…)`;
      expect(added).toEqual({ ...first, told: more });
      const down = await send(find, make, plan);
      const away = 'Deferred tools of `mail` are not available for now.';
      expect(down).toEqual({ ...first, told: `${more}\n${away}` });
      expect(await send(find, make, plan)).toEqual(down);
      const back = await send(find, make, post, plan);
      expect(back.start).toBe(first.start);
      expect(back.told.split(`${LIST}mail: post`)).toHaveLength(2);
    });

    it('starts over once without a tool that was removed', async () => {
      const { send } = startChat();
      await send(find, post, plan);
      await send(find, make, post, plan);
      const reduced = await send(find, post, plan);
      expect(reduced.reset).toBeDefined();
      expect(reduced.start).toContain('docs: find(…)\n');
      expect(reduced.told).toBe('');
      const without = await send(find, post);
      expect(without.reset).toBeDefined();
      expect(without.start).not.toContain('plan_day');
      expect(await send(find, post)).toEqual({ ...without, reset: undefined });
    });

    it('starts over once without a server that is hidden, not allowed or not selected', async () => {
      for (const lose of ['hidden', 'revoked', 'removed']) {
        const { send, access } = startChat();
        await send(find, post);
        if (lose === 'hidden') access.hidden.add('mail');
        else if (lose === 'revoked') access.servers.delete('mail');
        else access.selected = [find.name, `${Constants.mcp_server}${Constants.mcp_delimiter}mail`];
        const lost = await send(find);
        expect(lost).toEqual({
          start: `Searches.\n\n${LIST}docs: find(…)`,
          told: '',
          reset: ['mcp_hidden'],
        });
        expect(await send(find)).toEqual({ ...lost, reset: undefined });
      }
    });

    it('is told once in a note where the stored start has none', async () => {
      const earlier = startChat();
      await earlier.send(find);
      const old = earlier.anchor()!.filter(({ key }) => !key.startsWith('tool:search:'));
      const { send } = startChat(old);
      const first = await send(find);
      expect(first).toEqual({ start: 'Searches.', told: `${LIST}docs: find(…)`, reset: undefined });
      expect(await send(find)).toEqual(first);
    });

    it('leaves out what is gone when a paused run goes on', async () => {
      const chat = startChat();
      await chat.send(find, make, post);
      const resume = async (
        hidden: string[],
        tools: { name: string }[],
        updates?: ContextEntry[],
      ) => {
        const resumed = await prepareResumedTurnContext({
          req: request(),
          agent: setup(tools) as never,
          conversationId: 'c1',
          pin: {
            messageId: null,
            withheld: [],
            anchor: chat.anchor() ?? [],
            dispatch: true,
            updates,
          },
          readers: {
            getHiddenServers: async () => new Set(hidden),
            getAccessibleServers: async () => new Set(['docs', 'mail']),
          },
          db: {},
        });
        return describeSearch(resumed?.tools?.()?.toolDefinitions);
      };
      expect(await resume([], [find, make, post])).toContain('docs: find(…), make(…)\nmail: post');
      expect(await resume([], [find, make])).toContain('mail: post');
      expect(await resume(['mail'], [find])).toBe(`Searches.\n\n${LIST}docs: find(…)`);
      const told = [{ key: 'tool:search:mail', value: 'mail: post' }];
      await expect(resume(['mail'], [find, make], told)).rejects.toThrow('revoked while it was');
    });

    it('is left out when names break it', () => {
      const registry = new Map();
      registry.values = () => {
        throw new TypeError('push is not a function');
      };
      expect(toolGroupTools.listDeferredTools(registry)).toBe('');
    });
  });

  describe('what a person may no longer use', () => {
    const [alpha] = [mcpDef('find', 'alpha')];
    const action = {
      name: 'getOrder_action_shop---example---com',
      description: 'Reads an order',
      parameters: { type: 'object' as const, properties: {} },
    };
    const may = (USE: boolean) =>
      jest.fn(async () => ({ permissions: { MCP_SERVERS: { USE } } }) as never);
    const turn = async (
      contextAnchor: ContextEntry[] | null,
      tools: { name: string }[],
      getRoleByName = may(true),
      selectedToolNames: string[] = [],
    ) => {
      jest.spyOn(toolGroupTools, 'hasSdkToolDispatcher').mockReturnValue(true);
      const agent = {
        id: 'a',
        provider: 'anthropic',
        instructions: 'Base.',
        toolDefinitions: tools,
        toolRegistry: new Map(tools.map((tool) => [tool.name, tool])),
        selectedToolNames,
      };
      const [u1, a1, u2] = history();
      const messages = contextAnchor ? [u1, a1, u2] : [u1];
      const context = await prepareTurnContext({
        req: request({
          user: { id: 'user-1', role: 'USER' },
          resolvedConversation: { contextAnchor },
        }),
        agent: agent as never,
        messages,
        memories: Promise.resolve(undefined),
        readers: {
          getServerInstructions: async () => ({ alpha: 'Alpha rules.' }),
          getHiddenServers: async () => new Set<string>(),
          getAccessibleServers: async () => new Set(['alpha']),
        },
        conversationId: 'c1',
        db: { getRoleByName },
      });
      const told = renderAll(context, messages);
      applyTurnContextToAgents(context);
      return { context, sent: JSON.stringify([agent.instructions, agent.toolDefinitions, told]) };
    };

    it('leaves out a server once the role may use none, and keeps one that is only off', async () => {
      const start = (await turn(null, [alpha])).context!.pending!.anchor as ContextEntry[];
      expect((await turn(start, [])).sent).toContain('Alpha rules.');
      const role = may(false);
      const lost = await turn(start, [], role, [alpha.name]);
      expect(lost.sent).not.toMatch(/alpha/i);
      expect(role).toHaveBeenCalledTimes(1);
      const unread = jest.fn().mockRejectedValue(new Error('roles are down'));
      expect((await turn(start, [], unread)).sent).not.toMatch(/alpha/i);
      const loaded = may(true);
      await turn(start, [alpha], loaded);
      expect(loaded).not.toHaveBeenCalled();
    });

    it('leaves out one tool that a loaded server or action no longer has, also after a pause', async () => {
      const stop = {
        ...action,
        name: 'stopOrder_action_shop---example---com',
        description: 'Ends',
      };
      for (const [kept, lost] of [
        [alpha, { ...mcpDef('erase', 'alpha'), description: 'Erases all' }],
        [action, stop],
      ]) {
        const first = await turn(null, [kept, lost]);
        expect(first.sent).toContain(lost.description);
        const start = first.context!.pending!.anchor as ContextEntry[];
        const resume = (updates?: ContextEntry[]) =>
          prepareResumedTurnContext({
            req: request(),
            agent: { id: 'a', toolDefinitions: [kept], toolRegistry: new Map() } as never,
            conversationId: 'c1',
            pin: { messageId: null, withheld: [], anchor: start, updates },
            readers: { getHiddenServers: async () => new Set<string>() },
            db: {},
          });
        for (const selected of [[], [kept.name, lost.name]]) {
          const next = await turn(start, [kept], may(true), selected);
          expect(next.sent).not.toContain(lost.name);
          expect(next.context!.pending!.messageId).toBe('u2');
        }
        const resumed = (await resume())!.tools!()!;
        expect(resumed.toolDefinitions.map(({ name }) => name)).toEqual([kept.name]);
        await expect(resume(start)).rejects.toThrow('revoked while it was paused');
      }
    });

    it('keeps the start while a server does not answer', async () => {
      const start = (await turn(null, [alpha, action])).context!.pending!.anchor as ContextEntry[];
      const down = await turn(start, [action], may(true), [alpha.name, action.name]);
      expect(down.context!.plan.reset).toBeUndefined();
      expect(down.context!.plan.anchor).toEqual(start);
    });

    it('leaves out an action once it is not loaded', async () => {
      const first = await turn(null, [action]);
      expect(first.sent).toContain('Reads an order');
      const start = first.context!.pending!.anchor as ContextEntry[];
      for (const selected of [[], [action.name]]) {
        expect((await turn(start, [], may(true), selected)).sent).not.toContain('order');
      }
    });

    it('goes on after a pause without skills that are gone, and ends where a message tells of one', async () => {
      const catalog = (...names: string[]) => names.map((name) => `- ${name}: ${name}!`).join('\n');
      const anchor = [{ key: 'skills', value: catalog('bake', 'cook') }];
      const resume = (skills: string, updates?: ContextEntry[]) =>
        prepareResumedTurnContext({
          req: request(),
          agent: { id: 'a', contextParts: { skills } },
          conversationId: 'c1',
          pin: { messageId: null, withheld: [], anchor, updates },
          db: {},
        });
      expect((await resume(catalog('bake', 'cook'), anchor))?.block).toBe(anchor[0].value);
      expect((await resume(catalog('cook')))?.block).toBe('');
      await expect(resume(catalog('cook'), anchor)).rejects.toThrow('revoked while it was paused');
    });
  });

  it('previews current-turn message-scoped RAG context only once in previewLines', async () => {
    const m1 = { messageId: 'u1', isCreatedByUser: true, text: 'summarize file' };
    const ctx = await prepareTurnContext({
      req: request({ resolvedConversation: { contextAnchor: ANCHOR } }),
      agent: agent(),
      messages: [m1],
      memories: Promise.resolve(undefined),
      conversationId: 'c_preview_rag',
      db: {},
    });
    ctx!.plan.setRetrievedContext({ text: 'UNIQUE_RAG_SNIPPET_42' });
    const preview = ctx!.plan.previewLines(m1, 0) ?? [];
    const matches = preview.filter((line) => line.includes('UNIQUE_RAG_SNIPPET_42'));
    expect(matches).toHaveLength(1);
  });
});
