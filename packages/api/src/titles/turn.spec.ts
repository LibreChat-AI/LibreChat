import { Constants } from 'librechat-data-provider';
import type { TitleAttempt, TitleRun, TitleTasks } from './task';
import type { TitleGeneration } from './generate';
import type { TurnTitleRequest } from './turn';
import { asTurn } from '~/agents/chat/turn.helper';
import { admitTurnTitle } from './turn';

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
});
