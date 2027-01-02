import { Constants, RetentionMode } from 'librechat-data-provider';
import type { TitleAttempt, TitleRun, TitleTasks } from './task';
import type { TitleGeneration } from './generate';
import type { TurnTitleRequest } from './turn';
import { admitTurnTitle, getResumedTitleText, startTitleFields } from './turn';
import { readChatTurnState } from '~/agents/chat/state';
import { asTurn } from '~/agents/chat/turn.helper';

const createTasks = () => {
  const runs: TitleRun[] = [];
  const attempt: TitleAttempt = {
    id: 'attempt-1',
    run: jest.fn(async (input: TitleRun) => {
      runs.push(input);
      await input.generate(new AbortController().signal);
    }),
    stop: jest.fn(),
    discard: jest.fn(),
    release: jest.fn(async () => undefined),
  };
  const tasks: Pick<TitleTasks, 'admit'> = { admit: jest.fn(async () => attempt) };
  return { tasks, attempt, runs };
};

const request = (body: TurnTitleRequest['body'] = {}): TurnTitleRequest => ({
  user: { id: 'user-1', tenantId: 'tenant-1' },
  body: { text: 'Hello there', ...body },
  config: { timeouts: { titleMs: 1234 } },
});

const firstTurn: Parameters<typeof admitTurnTitle>[2] = {
  conversationId: 'convo-1',
  parentMessageId: Constants.NO_PARENT as string,
  isNewConvo: true,
};
const client = { titleConvo: jest.fn() };
const ready = Promise.resolve();
const signal = new AbortController().signal;

describe('admitTurnTitle', () => {
  it.each([
    ['a follow-up turn', { ...firstTurn, parentMessageId: 'parent-1' }, {}],
    ['an existing conversation', { ...firstTurn, isNewConvo: false }, {}],
    ['a temporary conversation', firstTurn, { isTemporary: true }],
  ])('admits nothing for %s', async (_case, turn, body) => {
    const { tasks } = createTasks();
    const title = await admitTurnTitle({ tasks, generate: jest.fn() }, request(body), turn);
    expect(title).toBeNull();
    expect(tasks.admit).not.toHaveBeenCalled();
  });

  it('uses the reviewed title only on a trusted session-start dispatch', async () => {
    const { tasks } = createTasks();
    const req = {
      ...request(),
      body: {
        text: 'First message',
        agentTrigger: {
          event: {
            type: 'agent.session.start',
            source: { type: 'internal', id: 'agent-session-start' },
          },
          metadata: { title: 'Reviewed title' },
        },
      },
    };
    const deps = { tasks, generate: jest.fn() };
    expect(
      await admitTurnTitle(deps, { ...req, ...asTurn({ triggered: true }, req) }, firstTurn),
    ).toBeNull();
    expect(tasks.admit).not.toHaveBeenCalled();
    expect(await admitTurnTitle(deps, req, firstTurn)).not.toBeNull();
  });

  it('admits nothing without a generator', async () => {
    expect(await admitTurnTitle(null, request(), firstTurn)).toBeNull();
  });

  it('admits under the signed-in owner and write context', async () => {
    const { tasks } = createTasks();
    await admitTurnTitle({ tasks, generate: jest.fn() }, request(), firstTurn);
    expect(tasks.admit).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        tenantId: 'tenant-1',
        conversationId: 'convo-1',
        ctx: expect.objectContaining({ userId: 'user-1' }),
      }),
    );
  });

  it('starts an immediate title at turn start, from the user text and the title deadline', async () => {
    const { tasks, runs } = createTasks();
    const generate = jest.fn(async (_req: TurnTitleRequest, _input: TitleGeneration) => 'Title');
    const title = await admitTurnTitle({ tasks, generate }, request(), firstTurn);

    title?.begin({ timing: 'immediate', client, ready, signal });
    title?.finish({ timing: 'immediate', stopped: false, client, ready });

    expect(runs).toHaveLength(1);
    expect(runs[0]).toEqual(expect.objectContaining({ ready, timeoutMs: 1234 }));
    expect(generate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ text: 'Hello there', client, immediate: true }),
    );
  });

  it('starts a final title only after a reply that was not stopped', async () => {
    const { tasks, attempt, runs } = createTasks();
    const generate = jest.fn(async (_req: TurnTitleRequest, _input: TitleGeneration) => 'Title');
    const title = await admitTurnTitle({ tasks, generate }, request(), firstTurn);

    title?.begin({ timing: 'final', client, ready, signal });
    expect(runs).toHaveLength(0);
    title?.finish({ timing: 'final', stopped: false, client, ready });

    expect(runs).toHaveLength(1);
    expect(generate.mock.calls[0][1]).not.toHaveProperty('immediate');
    expect(attempt.stop).not.toHaveBeenCalled();
  });

  it('stops a running title as soon as the user stops the turn', async () => {
    const { tasks, attempt } = createTasks();
    const title = await admitTurnTitle({ tasks, generate: jest.fn() }, request(), firstTurn);
    const job = new AbortController();

    title?.begin({ timing: 'immediate', client, ready, signal: job.signal });
    expect(attempt.stop).not.toHaveBeenCalled();
    job.abort();

    expect(attempt.stop).toHaveBeenCalledTimes(1);
  });

  it('stops at once when the turn was already stopped before the title began', async () => {
    const { tasks, attempt } = createTasks();
    const title = await admitTurnTitle({ tasks, generate: jest.fn() }, request(), firstTurn);
    const job = new AbortController();
    job.abort();

    title?.begin({ timing: 'immediate', client, ready, signal: job.signal });

    expect(attempt.stop).toHaveBeenCalled();
  });

  it('keeps the title running when the completed job aborts its signal after finish', async () => {
    const { tasks, attempt } = createTasks();
    const title = await admitTurnTitle({ tasks, generate: jest.fn() }, request(), firstTurn);
    const job = new AbortController();

    title?.begin({ timing: 'immediate', client, ready, signal: job.signal });
    title?.finish({ timing: 'immediate', stopped: false, client, ready });
    job.abort();

    expect(attempt.stop).not.toHaveBeenCalled();
  });

  it('stops a title still generating when the turn was stopped, and starts none', async () => {
    const { tasks, attempt, runs } = createTasks();
    const title = await admitTurnTitle({ tasks, generate: jest.fn() }, request(), firstTurn);

    title?.finish({ timing: 'final', stopped: true, client, ready });

    expect(attempt.stop).toHaveBeenCalled();
    expect(runs).toHaveLength(0);
  });

  it('titles an attachment-only first turn from its file names', async () => {
    const { tasks } = createTasks();
    const generate = jest.fn(async (_req: TurnTitleRequest, _input: TitleGeneration) => 'Title');
    const files = [{ filename: 'report.pdf' }] as NonNullable<TurnTitleRequest['body']>['files'];
    const title = await admitTurnTitle(
      { tasks, generate },
      request({ text: '', files }),
      firstTurn,
    );

    title?.begin({ timing: 'immediate', client, ready, signal });

    expect(generate.mock.calls[0][1].text).toContain('report.pdf');
  });

  it('disposes at once without a running title, and after one settles', async () => {
    const { tasks, attempt } = createTasks();
    const title = await admitTurnTitle({ tasks, generate: jest.fn() }, request(), firstTurn);
    const now = jest.fn();
    title?.afterTitle(now);
    expect(now).toHaveBeenCalledTimes(1);

    let settle!: () => void;
    (attempt.run as jest.Mock).mockImplementationOnce(
      () => new Promise<void>((resolve) => (settle = resolve)),
    );
    title?.begin({ timing: 'immediate', client, ready, signal });
    const later = jest.fn();
    title?.afterTitle(later);
    await Promise.resolve();
    expect(later).not.toHaveBeenCalled();
    settle();
    await new Promise((resolve) => setImmediate(resolve));
    expect(later).toHaveBeenCalledTimes(1);
  });

  it('retries an untitled due chat after the turn succeeds, even under immediate timing', async () => {
    const { tasks, attempt, runs } = createTasks();
    const generate = jest.fn(async (_req: TurnTitleRequest, _input: TitleGeneration) => 'Title');
    const retryTurn = {
      conversationId: 'convo-1',
      parentMessageId: 'msg-1',
      isNewConvo: false,
      conversation: { title: 'New Chat', titleDue: true },
    };

    const title = await admitTurnTitle(
      { tasks, generate },
      request({ text: 'Regenerated prompt' }),
      retryTurn,
    );
    expect(title).not.toBeNull();
    expect(tasks.admit).toHaveBeenCalledTimes(1);

    title?.begin({ timing: 'immediate', client, ready, signal });
    expect(runs).toHaveLength(0);

    title?.finish({ timing: 'immediate', stopped: false, client, ready });
    expect(runs).toHaveLength(1);
    expect(generate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ text: 'Regenerated prompt', client }),
    );
    expect(generate.mock.calls[0][1]).not.toHaveProperty('immediate');
    expect(attempt.stop).not.toHaveBeenCalled();
  });

  it.each([
    ['an old untitled chat without titleDue', { title: 'New Chat' }, {}],
    [
      'a manually renamed New Chat',
      { title: 'New Chat', titleSetByUser: true, titleDue: true },
      {},
    ],
    ['an already titled chat', { title: 'Existing', titleDue: true }, {}],
    ['a temporary chat', { title: 'New Chat', titleDue: true, isTemporary: true }, {}],
    ['a subagent thread', { title: 'New Chat', titleDue: true, subagentThread: { depth: 1 } }, {}],
    ['a compaction turn', { title: 'New Chat', titleDue: true }, { compact: true }],
    ['an answer edit', { title: 'New Chat', titleDue: true }, { editedContent: { index: 0 } }],
    ['a continuation', { title: 'New Chat', titleDue: true }, { isContinued: true }],
  ])('does not retry a title for %s', async (_case, conversation, body) => {
    const { tasks } = createTasks();
    const title = await admitTurnTitle({ tasks, generate: jest.fn() }, request(body), {
      conversationId: 'convo-1',
      parentMessageId: 'msg-1',
      isNewConvo: false,
      conversation,
    });
    expect(title).toBeNull();
    expect(tasks.admit).not.toHaveBeenCalled();
  });

  it('skips retry generation when the reply failed, was refused, filtered, guardrailed, or renamed mid-turn', async () => {
    for (const [endClient, conversation, content] of [
      [{ ...client, truncationSink: { calls: { agent: 'refused' } } }, undefined, undefined],
      [{ ...client, truncationSink: { calls: { agent: 'filtered' } } }, undefined, undefined],
      [{ ...client, truncationSink: { intervention: 'input' } }, undefined, undefined],
      [client, { title: 'New Chat', titleSetByUser: true }, undefined],
      [client, undefined, [{ type: 'error', error: 'Upstream 500' }]],
    ] as const) {
      const { tasks, attempt, runs } = createTasks();
      const title = await admitTurnTitle(
        { tasks, generate: jest.fn() },
        request({ text: 'Follow-up' }),
        {
          conversationId: 'convo-1',
          parentMessageId: 'msg-1',
          isNewConvo: false,
          conversation: { title: 'New Chat', titleDue: true },
        },
      );
      title?.finish({
        timing: 'final',
        stopped: false,
        client: endClient,
        ready,
        conversation,
        content,
      });
      expect(content ? attempt.discard : attempt.stop).toHaveBeenCalled();
      expect(runs).toHaveLength(0);
    }
  });

  it('keeps running a first-turn title in finish after a mid-turn rename (final and immediate)', async () => {
    const renamed = { title: 'Renamed Mid-Turn', titleSetByUser: true };

    const finalTasks = createTasks();
    const finalTitle = await admitTurnTitle(
      { tasks: finalTasks.tasks, generate: jest.fn() },
      request(),
      firstTurn,
    );
    finalTitle?.begin({ timing: 'final', client, ready, signal: new AbortController().signal });
    finalTitle?.finish({
      timing: 'final',
      stopped: false,
      client,
      ready,
      conversation: renamed,
    });
    expect(finalTasks.attempt.stop).not.toHaveBeenCalled();
    expect(finalTasks.runs).toHaveLength(1);

    const immediateTasks = createTasks();
    const immediateTitle = await admitTurnTitle(
      { tasks: immediateTasks.tasks, generate: jest.fn() },
      request(),
      firstTurn,
    );
    immediateTitle?.begin({
      timing: 'immediate',
      client,
      ready,
      signal: new AbortController().signal,
    });
    immediateTitle?.finish({
      timing: 'immediate',
      stopped: false,
      client,
      ready,
      conversation: renamed,
    });
    expect(immediateTasks.attempt.stop).not.toHaveBeenCalled();
    expect(immediateTasks.runs).toHaveLength(1);
  });

  it('clears titleDue and releases when the resolved endpoint disables titles', async () => {
    const { tasks, attempt, runs } = createTasks();
    const req: TurnTitleRequest = {
      ...request(),
      config: { endpoints: { openAI: { titleConvo: false } } },
    };
    const title = await admitTurnTitle({ tasks, generate: jest.fn() }, req, {
      ...firstTurn,
      endpoint: 'agents',
    });
    expect(readChatTurnState(req).titleDue).toBe(true);

    title?.configure({ options: { agent: { endpoint: 'openAI' } }, titleConvo: jest.fn() });
    expect(readChatTurnState(req).titleDue).toBe(false);
    expect(attempt.release).toHaveBeenCalledTimes(1);

    title?.finish({ timing: 'final', stopped: false, client, ready });
    expect(runs).toHaveLength(0);
  });

  it('allows resumed approval titling on a due retry turn and skips manually named or blocked turns', () => {
    expect(
      getResumedTitleText({
        isFirstTurn: false,
        conversation: { title: 'New Chat', titleDue: true },
        userMessage: { text: 'Follow-up after failed first turn' },
      }),
    ).toBe('Follow-up after failed first turn');
    expect(
      getResumedTitleText({
        isFirstTurn: false,
        conversation: { title: 'New Chat' },
        userMessage: { text: 'Old untitled chat' },
      }),
    ).toBeUndefined();
    expect(
      getResumedTitleText({
        isFirstTurn: true,
        conversation: { title: 'New Chat', titleSetByUser: true },
        userMessage: { text: 'Manually named New Chat' },
      }),
    ).toBeUndefined();
    expect(
      getResumedTitleText({
        isFirstTurn: false,
        conversation: { title: 'New Chat', titleDue: true },
        userMessage: { text: 'Blocked reply' },
        client: { truncationSink: { calls: { agent: 'refused' } } },
      }),
    ).toBeUndefined();
  });

  it('titles a reply that has readable text alongside a trailing error part, in both finish and resume', async () => {
    const { tasks, attempt, runs } = createTasks();
    const title = await admitTurnTitle(
      { tasks, generate: jest.fn(async () => 'Useful Title') },
      request({ text: 'Follow-up' }),
      {
        conversationId: 'convo-1',
        parentMessageId: 'msg-1',
        isNewConvo: false,
        conversation: { title: 'New Chat', titleDue: true },
      },
    );
    title?.finish({
      timing: 'final',
      stopped: false,
      client,
      ready,
      content: [
        { type: 'text', text: 'Here is a long useful answer for the user.' },
        { type: 'error', error: 'Stream closed late' },
      ],
    });
    expect(attempt.discard).not.toHaveBeenCalled();
    expect(runs).toHaveLength(1);

    expect(
      getResumedTitleText({
        isFirstTurn: false,
        conversation: { title: 'New Chat', titleDue: true },
        userMessage: { text: 'Resumed after earlier transient error' },
        content: [
          { type: 'error', error: 'Pre-pause transient error' },
          { type: 'text', text: 'The resumed turn answered cleanly.' },
        ],
      }),
    ).toBe('Resumed after earlier transient error');
  });

  it('matches dev first-turn temporary behavior when req.body.isTemporary is not set', async () => {
    const { tasks } = createTasks();
    const req: TurnTitleRequest = {
      ...request(),
      config: { interfaceConfig: { retentionMode: RetentionMode.EPHEMERAL } },
    };
    const title = await admitTurnTitle({ tasks, generate: jest.fn() }, req, firstTurn);
    expect(title).not.toBeNull();
  });

  it('rejects triggered, compact, editedContent, and continued retry turns in getResumedTitleText', () => {
    const base = {
      isFirstTurn: false,
      conversation: { title: 'New Chat', titleDue: true },
      userMessage: { text: 'Follow-up' },
    };
    for (const extra of [
      { triggered: true },
      { compact: true },
      { editedContent: true },
      { isContinued: true },
    ]) {
      expect(getResumedTitleText({ ...base, ...extra } as never)).toBeUndefined();
    }
  });

  it('computes startTitleFields for admitted retries, skipped new chats, and ordinary turns', () => {
    expect(startTitleFields({ admitted: true, isNewConvo: false, hasGenerator: true })).toEqual({
      titlePending: true,
    });
    expect(startTitleFields({ admitted: false, isNewConvo: true, hasGenerator: true })).toEqual({
      titlePending: false,
    });
    expect(startTitleFields({ admitted: true, isNewConvo: true, hasGenerator: true })).toEqual({});
    expect(startTitleFields({ admitted: false, isNewConvo: false, hasGenerator: true })).toEqual(
      {},
    );
    expect(startTitleFields({ admitted: false, isNewConvo: true, hasGenerator: false })).toEqual(
      {},
    );
  });
});
