import type { ChatStreamStatus } from '../../../core/types';
import type { ChatTurnEnding } from '../events';
import type { Run } from '../runs';
import { createRuns } from '../runs';

const run: Run = {
  turnId: 'saved-chat:3000',
  conversationId: 'saved-chat',
  createdAt: 3000,
  resumed: false,
};
const outcome = (createdAt: number, status: 'complete' | 'aborted' | 'error') => ({
  createdAt,
  status,
  userMessageId: 'asked',
  responseMessageId: 'answer',
});
const running: ChatStreamStatus = { active: true, createdAt: 3000 };
const failure = (status: number) =>
  Object.assign(new Error('Chat request failed'), { response: { status } });

let ended: ChatTurnEnding[];
let runs: ReturnType<typeof createRuns>;
const panel = {};
beforeEach(() => {
  jest.useFakeTimers();
  ended = [];
  runs = createRuns((ending) => void ended.push(ending));
});
afterEach(() => jest.useRealTimers());

const pass = async (ms: number) => {
  await jest.advanceTimersByTimeAsync(ms);
};

describe('a reply nobody follows', () => {
  it('is asked about less and less often until the server says how it ended', async () => {
    const ask = jest.fn(async () => running);
    runs.use(ask);
    runs.lose(run, panel);
    await pass(1999);
    expect(ask).not.toHaveBeenCalled();
    for (const [index, wait] of [1, 4000, 8000, 15000, 30000, 60000, 60000].entries()) {
      await pass(wait);
      expect(ask).toHaveBeenCalledTimes(index + 1);
    }
    ask.mockResolvedValue({ active: false, terminalOutcome: outcome(3000, 'error') });
    await pass(60000);
    expect(ended).toEqual([
      {
        type: 'turn',
        phase: 'failed',
        conversationId: 'saved-chat',
        turnId: 'saved-chat:3000',
        resumed: false,
        left: true,
        responseId: 'answer',
      },
    ]);
    await pass(600000);
    expect(ask).toHaveBeenCalledTimes(8);
  });

  it.each([
    [true, 'user'],
    [false, 'unknown'],
  ])('waits for the answer to a stop (taken: %s)', async (own, reason) => {
    const stop: { own: boolean; answered?: Promise<void> } = {
      own: false,
      answered: Promise.resolve(),
    };
    const ask = jest.fn(async () => ({ active: false, terminalOutcome: outcome(3000, 'aborted') }));
    runs.use(ask);
    runs.lose({ ...run, stop }, panel);
    await pass(2000);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ended).toEqual([]);
    Object.assign(stop, { own, answered: undefined });
    await pass(4000);
    expect(ended).toMatchObject([{ phase: 'stopped', reason, left: true }]);
    await pass(600000);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it.each<[string, ChatStreamStatus]>([
    ['nothing is known of it', { active: false }],
    ['another reply runs', { active: true, createdAt: 4000 }],
    ['another reply ended last', { active: false, terminalOutcome: outcome(4000, 'complete') }],
  ])('is dropped without a word when %s', async (_why, status) => {
    const ask = jest.fn(async () => status);
    runs.use(ask);
    runs.lose(run, panel);
    await pass(600000);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ended).toEqual([]);
  });

  it.each([
    [401, 1],
    [403, 1],
    [404, 1],
    [503, 3],
  ])('is given up after %i only when asking again is pointless', async (status, calls) => {
    const ask = jest.fn(() => Promise.reject(failure(status)));
    runs.use(ask);
    runs.lose(run, panel);
    await pass(14000);
    expect(ask).toHaveBeenCalledTimes(calls);
  });

  it('waits for a panel that can ask, and stops with it', async () => {
    const ask = jest.fn(async () => running);
    runs.lose(run, panel);
    await pass(600000);
    runs.use(ask);
    await pass(2000);
    expect(ask).toHaveBeenCalledTimes(1);
    runs.use(undefined);
    await pass(600000);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('is left alone while any panel follows it, and never ends twice', async () => {
    const ask = jest.fn(async () => running);
    const other = {};
    runs.use(ask);
    runs.follow(run.turnId, panel);
    runs.follow(run.turnId, other);
    runs.lose(run, panel);
    await pass(600000);
    expect(ask).not.toHaveBeenCalled();
    const ending: ChatTurnEnding = {
      type: 'turn',
      phase: 'finished',
      conversationId: 'saved-chat',
      turnId: run.turnId,
      resumed: true,
      left: false,
    };
    runs.end(ending);
    runs.end(ending);
    runs.lose(run, other);
    await pass(600000);
    expect(ask).not.toHaveBeenCalled();
    expect(ended).toEqual([ending]);
  });

  it('ignores an answer that comes after the reply is followed again', async () => {
    let answer: (status: ChatStreamStatus) => void = () => undefined;
    runs.use(() => new Promise((resolve) => (answer = resolve)));
    runs.lose(run, panel);
    await pass(2000);
    runs.follow(run.turnId, panel);
    answer({ active: false, terminalOutcome: outcome(3000, 'complete') });
    await pass(0);
    expect(ended).toEqual([]);
  });

  it('is forgotten with its account', async () => {
    const ask = jest.fn(async () => running);
    runs.use(ask);
    runs.lose(run, panel);
    runs.forget();
    await pass(600000);
    expect(ask).not.toHaveBeenCalled();
  });
});
