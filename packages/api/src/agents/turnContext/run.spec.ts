import { MemoryAccess } from 'librechat-data-provider';
import type { RunContextParams, RunHistoryMessage } from './run';
import { openRunContext } from './run';

const NOW = Date.parse('2026-12-27T10:00:00.000Z');
const BOTH = 'blue paint\ngreen paint';
const PIN = { messageId: null, withheld: [] };

function setup({
  config = {},
  allowed = true,
  memory = 'green paint',
  anchor = null,
  earlier = [],
  sent = [asked],
  paused,
}: {
  config?: object;
  allowed?: boolean;
  memory?: string;
  anchor?: object[] | null;
  earlier?: RunHistoryMessage[];
  sent?: RunHistoryMessage[];
  paused?: RunContextParams['paused'];
} = {}) {
  const db = {
    getMessages: jest.fn(async () => []),
    getRoleByName: jest.fn(async () => null),
    getUserMemories: jest.fn(async () => []),
    getFormattedMemories: jest.fn(async () => ({ withKeys: '', withoutKeys: '', totalTokens: 0 })),
    getConvoContextAnchor: jest.fn(async () => anchor),
    setConvoContextAnchor: jest.fn(async () => true),
    setMessageContextAnchor: jest.fn(async () => true),
  };
  const memories = {
    rights: jest.fn(async () => ({ allowed, reader: allowed ? 'person' : 'key' }) as const),
    load: jest.fn(async () =>
      allowed ? { withKeys: '1. paint: green', withoutKeys: memory, totalTokens: 2 } : undefined,
    ),
    read: jest.fn(async () => ({ contents: [] })),
  };
  const req = { user: { id: 'user-1' }, config } as unknown as RunContextParams['req'];
  const primary = {
    id: 'agent-1',
    provider: 'openAI',
    model: 'gpt-4o',
    instructions: 'Be brief.',
    memory_access: MemoryAccess.read,
  } as unknown as RunContextParams['primary'];
  const params: RunContextParams = {
    req,
    primary,
    paused,
    memories,
    handoffs: [],
    configServers: {},
    conversationId: 'chat-1',
    mcpManager: { getInstructions: () => ({}) } as unknown as RunContextParams['mcpManager'],
    messages: [...earlier, ...sent],
    stored: earlier.length,
    clock: { config, turnStartedAt: NOW, conversationCreatedAt: new Date(NOW).toISOString() },
  };
  const deps = {
    ...db,
    getMCPRegistry: () => ({ getUserHiddenServerNames: async () => new Set() }),
  } as unknown as Parameters<typeof openRunContext>[1];
  return { db, req, primary, memories, open: () => openRunContext(params, deps) };
}

const asked: RunHistoryMessage = { messageId: 'asked', role: 'user', content: 'And now?' };
const answered: RunHistoryMessage = {
  messageId: 'answered',
  role: 'assistant',
  content: 'Let me see',
};

const earlier: RunHistoryMessage[] = [
  {
    messageId: 'first',
    isCreatedByUser: true,
    role: 'user',
    content: 'Hi',
    createdAt: '2026-12-27T09:00:00.000Z',
  },
  {
    messageId: 'answer',
    isCreatedByUser: false,
    role: 'assistant',
    content: 'Hello',
    createdAt: '2026-12-27T09:00:01.000Z',
  },
];

const nothingRead = ({ db, memories }: Pick<ReturnType<typeof setup>, 'db' | 'memories'>) => {
  for (const read of [...Object.values(db), ...Object.values(memories)]) {
    expect(read).not.toHaveBeenCalled();
  }
};

describe('the turn context of a run outside the web chat', () => {
  it('does not start with a run that goes on after a pause without one', async () => {
    const run = setup({ earlier, paused: {} });
    await expect(run.open()).resolves.toBeUndefined();
    nothingRead(run);
  });

  it('reads no anchor of a conversation that begins, and stores one with its turn', async () => {
    const run = setup();
    const context = await run.open();
    expect(run.db.getConvoContextAnchor).not.toHaveBeenCalled();
    await context?.complete(run.primary);
    context?.finish();
    expect(JSON.stringify(run.primary)).toContain('green paint');
    expect(context?.pin).toMatchObject({ withheld: [] });
    expect(run.db.setConvoContextAnchor).not.toHaveBeenCalled();
    await context?.storeAnchor();
    expect(JSON.stringify(run.db.setConvoContextAnchor.mock.calls)).toContain('green paint');
  });

  it('tells what has changed since the anchor beside the new message', async () => {
    const anchor = [{ key: 'memory', value: 'blue paint' }];
    const run = setup({ earlier, anchor, memory: BOTH });
    const context = await run.open();
    await context?.complete(run.primary);
    context?.finish();
    expect(JSON.stringify(run.primary)).toContain('blue paint');
    expect(JSON.stringify(run.primary)).not.toContain('green paint');
    expect(context?.notes?.get(2)).toContain('green paint');
    expect(run.req.turnContextUpdates).toMatchObject({ messageId: 'asked' });
  });

  it('drops a memory that is no longer there from the prompt', async () => {
    const run = setup({ earlier, anchor: [{ key: 'memory', value: 'blue paint' }] });
    const context = await run.open();
    await context?.complete(run.primary);
    context?.finish();
    const told = `${JSON.stringify(run.primary)}${[...(context?.notes?.values() ?? [])]}`;
    expect(told).toContain('green paint');
    expect(told).not.toContain('blue paint');
    await context?.storeAnchor();
    expect(JSON.stringify(run.db.setMessageContextAnchor.mock.calls)).toContain('green paint');
  });

  it('tells it beside the last message of the person when the turn ends with another', async () => {
    const anchor = [{ key: 'memory', value: 'blue paint' }];
    const run = setup({ earlier, anchor, memory: BOTH, sent: [asked, answered] });
    const context = await run.open();
    expect(context?.notes?.get(2)).toContain('green paint');
    expect(context?.notes?.has(3)).toBe(false);
    expect(run.req.turnContextUpdates).toMatchObject({ messageId: 'asked' });
  });

  it('tells nothing with a turn that has no message of the person', async () => {
    const anchor = [{ key: 'memory', value: 'blue paint' }];
    const run = setup({ earlier, anchor, memory: BOTH, sent: [answered] });
    const context = await run.open();
    await context?.complete(run.primary);
    context?.finish();
    expect(JSON.stringify(run.primary)).toContain('blue paint');
    expect(JSON.stringify([...(context?.notes?.values() ?? [])])).not.toContain('green paint');
    expect(run.req.turnContextUpdates).toBeUndefined();
  });

  it('leaves out passages that web chat stored, as it does not look for their files', async () => {
    const value = JSON.stringify({ owners: ['report'], text: 'The report says so' });
    const context = await setup({
      earlier: [{ ...earlier[0], contextUpdates: [{ key: 'rag', value }] }, earlier[1]],
      anchor: [{ key: 'memory', value: 'green paint' }],
    }).open();
    expect(JSON.stringify([...(context?.notes ?? [])])).not.toContain('The report says so');
  });

  it('keeps an anchored memory from a caller without the right to it', async () => {
    const run = setup({
      allowed: false,
      earlier: [
        { ...earlier[0], contextUpdates: [{ key: 'memory', value: 'red paint' }] },
        earlier[1],
      ],
      anchor: [{ key: 'memory', value: 'blue paint' }],
    });
    const context = await run.open();
    await context?.complete(run.primary);
    context?.finish();
    expect(`${JSON.stringify(run.primary)}${[...(context?.notes?.values() ?? [])]}`).not.toContain(
      'paint',
    );
    expect(JSON.stringify(run.req.turnContextUpdates ?? {})).not.toContain('paint');
    await context?.storeAnchor();
    expect(JSON.stringify(run.db.setConvoContextAnchor.mock.calls)).not.toContain('paint');
  });

  it('hands the pin of a pause on to the next one', async () => {
    const run = setup({ earlier, paused: { pin: PIN } });
    const context = await run.open();
    expect(context?.pin).toBe(PIN);
    expect(context?.notes).toBeUndefined();
    expect(run.memories.load).not.toHaveBeenCalled();
  });

  describe('with an answer to a question before a summary', () => {
    const question = {
      type: 'tool_call',
      tool_call: { id: 'call', name: 'ask_user_question', args: '{"question":"Which colour?"}' },
    };
    const row = (messageId: string, role: string, content: object[]): RunHistoryMessage => ({
      messageId,
      role,
      content: content as RunHistoryMessage['content'],
      isCreatedByUser: role === 'user',
    });
    const summarized = [
      row('q', 'assistant', [
        { ...question, tool_call: { ...question.tool_call, output: 'Blue' } },
      ]),
      row('s', 'assistant', [{ type: 'summary', text: 'Until now', tokenCount: 5 }]),
    ];

    it('tells it with the new message and keeps it there', async () => {
      const run = setup({ earlier: summarized });
      const context = await run.open();
      expect(context?.notes?.get(2)).toContain('Q: Which colour?\nA: Blue');
      expect(context?.answers).toBeUndefined();
      const told = run.req.turnContextUpdates;
      expect(told).toMatchObject({
        messageId: 'asked',
        entries: expect.arrayContaining([expect.objectContaining({ key: 'answers' })]),
      });

      const next = setup({
        earlier: [
          ...summarized,
          { ...asked, isCreatedByUser: true, contextUpdates: told?.entries },
        ],
        sent: [{ ...asked, messageId: 'next' }],
      });
      const later = await next.open();
      expect(later?.notes?.get(2)).toBe(context?.notes?.get(2));
      expect(later?.notes?.get(3) ?? '').not.toContain('Blue');
    });

    it('hands it out apart when the turn has no message of the person', async () => {
      const run = setup({ earlier: summarized, sent: [{ ...answered, role: 'tool' }] });
      const context = await run.open();
      expect(context?.answers).toContain('Q: Which colour?\nA: Blue');
      expect(JSON.stringify([...(context?.notes ?? [])])).not.toContain('Blue');
      expect(run.req.turnContextUpdates).toBeUndefined();
    });
  });
});
