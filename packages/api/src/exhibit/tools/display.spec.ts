import { Types } from 'mongoose';
import type { ArtifactAnswer, LeanArtifactReport } from '@librechat/data-schemas';
import type { ArtifactChannel } from './display';
import { awaitDisplay, createArtifactChannel } from './display';

const report: LeanArtifactReport = {
  _id: new Types.ObjectId(),
  user: new Types.ObjectId(),
  artifactId: 'one',
  number: 2,
  source: 'viewer',
  renderId: 'render',
  status: 'ok',
  errors: [],
  violations: [],
  failedRequests: [],
  expiresAt: new Date(),
  createdAt: new Date(),
  updatedAt: new Date(),
};
const NOTHING: ArtifactAnswer = { report: null, declined: false };
const DECLINED: ArtifactAnswer = { report: null, declined: true };
const REPORTED: ArtifactAnswer = { report, declined: false };

const artifact = { artifactId: 'one', version: 2, kind: 'html' as const, title: 'Sales' };
const logger = { error: jest.fn() };
const hasActiveSubscriber = jest.fn(async (_streamId: string, _createdAt: number) => true);
const emitChunk = jest.fn(async (..._args: unknown[]) => {});
const find = jest.fn(async (_ask: string) => NOTHING);

const open = () =>
  createArtifactChannel({
    streamId: 'chat',
    jobCreatedAt: 7,
    streams: { hasActiveSubscriber, emitChunk },
  });
/** The outcome, and after how many milliseconds it was there. */
async function ask(
  channel: ArtifactChannel | undefined,
  options: { wait?: number; signal?: AbortSignal; isKnown?: boolean; version?: number } = {},
) {
  const { wait = 3_000, version = 2, ...rest } = options;
  const started = Date.now();
  const found = await awaitDisplay({
    artifact: { ...artifact, version },
    channel,
    logger,
    wait,
    find,
    ...rest,
  });
  return { found, ms: Date.now() - started };
}
const settle = async <T>(work: Promise<T>): Promise<T> => {
  await jest.advanceTimersByTimeAsync(20_000);
  const result = await work;
  expect(jest.getTimerCount()).toBe(0);
  return result;
};
/** Answers once this many milliseconds have passed from now. */
const answerAfter = (ms: number, answer: ArtifactAnswer) => {
  const due = Date.now() + ms;
  find.mockImplementation(async () => (Date.now() >= due ? answer : NOTHING));
};

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  find.mockImplementation(async () => NOTHING);
  hasActiveSubscriber.mockImplementation(async () => true);
  emitChunk.mockImplementation(async () => {});
});
afterEach(() => jest.useRealTimers());

describe('awaitDisplay', () => {
  it('asks the client once and returns its report', async () => {
    answerAfter(800, REPORTED);
    expect(await settle(ask(open()))).toEqual({ found: report, ms: 900 });
    expect(hasActiveSubscriber.mock.calls).toEqual([['chat', 7]]);
    expect(emitChunk.mock.calls).toEqual([
      [
        'chat',
        { event: 'on_artifact_version', data: { ...artifact, ask: find.mock.calls[0][0] } },
        { expectedCreatedAt: 7 },
      ],
    ]);
  });

  it('names each question anew', async () => {
    await settle(ask(open()));
    const [first] = find.mock.calls[0];
    find.mockClear();
    await settle(ask(open()));
    const [second] = find.mock.calls[0];
    expect(second).not.toBe(first);
  });

  it('gives up in time, after few reads', async () => {
    const { found, ms } = await settle(ask(open()));
    expect(found).toBe('no_answer');
    expect(ms).toBeLessThanOrEqual(3_000);
    expect(find).toHaveBeenCalledTimes(5);
  });

  it('looks once a second when it may wait longer', async () => {
    answerAfter(8_500, REPORTED);
    expect(await settle(ask(open(), { wait: 10_000 }))).toEqual({ found: report, ms: 9_000 });
    expect(find).toHaveBeenCalledTimes(11);
  });

  it.each([
    ['there is no chat stream', () => undefined],
    ['nobody is connected', () => (hasActiveSubscriber.mockResolvedValue(false), open())],
    [
      'it is not known whether somebody is',
      () => (hasActiveSubscriber.mockRejectedValue(new Error('redis://secret')), open()),
    ],
  ])('neither waits nor asks nor reads when %s', async (_name, channel) => {
    expect(await settle(ask(channel()))).toEqual({ found: 'no_viewer', ms: 0 });
    expect(emitChunk).not.toHaveBeenCalled();
    expect(find).not.toHaveBeenCalled();
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('secret');
  });

  it('does not wait longer for Redis than for the client', async () => {
    hasActiveSubscriber.mockImplementation(() => new Promise(() => {}));
    expect(await settle(ask(open()))).toEqual({ found: 'no_viewer', ms: 3_000 });
  });

  it('stops soon after the client has declined', async () => {
    answerAfter(300, DECLINED);
    expect(await settle(ask(open()))).toEqual({ found: 'not_open', ms: 900 });
  });

  it('takes the report of another tab over a no', async () => {
    find.mockResolvedValueOnce(DECLINED).mockResolvedValueOnce({ report, declined: true });
    expect(await settle(ask(open()))).toEqual({ found: report, ms: 900 });
  });

  it('ends at once when the run is stopped', async () => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 1_000);
    expect(await settle(ask(open(), { signal: stop.signal }))).toEqual({
      found: 'stopped',
      ms: 1_000,
    });
    const reads = find.mock.calls.length;
    expect(await settle(ask(open(), { signal: stop.signal }))).toEqual({ found: 'stopped', ms: 0 });
    expect(find).toHaveBeenCalledTimes(reads);
  });

  it('ends at once also while a read hangs', async () => {
    const stop = new AbortController();
    find.mockImplementation(() => new Promise(() => {}));
    setTimeout(() => stop.abort(), 1_000);
    expect((await settle(ask(open(), { signal: stop.signal }))).ms).toBe(1_000);
    expect(await settle(ask(open()))).toEqual({ found: 'no_answer', ms: 3_000 });
  });

  it('goes on when reading or asking fails, and logs no details', async () => {
    emitChunk.mockRejectedValue(new Error('secret'));
    find.mockRejectedValueOnce(new Error('secret')).mockResolvedValueOnce(REPORTED);
    expect((await settle(ask(open()))).found).toBe(report);
    expect(logger.error).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('secret');
  });

  it('waits no longer for several artifacts of one batch than for one', async () => {
    const channel = open();
    const started = Date.now();
    const both = Promise.all([ask(channel), ask(channel, { version: 3 })]);
    const third = both.then(async () => ask(channel, { version: 4 }));
    const found = await settle(Promise.all([both, third]));
    expect(found.flat().map((one) => one.found)).toEqual(['no_answer', 'no_answer', 'no_answer']);
    expect(Math.max(...found[0].map(({ ms }) => ms))).toBeLessThanOrEqual(3_000);
    expect(channel?.until).toBe(started + 3_000);
    expect(hasActiveSubscriber).toHaveBeenCalledTimes(1);
  });

  it('first looks for a report of a version that is not new', async () => {
    find.mockResolvedValueOnce(REPORTED);
    expect(await settle(ask(undefined, { isKnown: true }))).toEqual({ found: report, ms: 0 });
    expect(await settle(ask(undefined, { isKnown: true }))).toEqual({ found: 'no_viewer', ms: 0 });
  });

  it('counts that first look towards the time of the batch', async () => {
    const channel = open();
    const first = settle(ask(channel));
    expect((await first).ms).toBeLessThanOrEqual(3_000);
    find.mockImplementation(() => new Promise(() => {}));
    expect(await settle(ask(channel, { isKnown: true }))).toEqual({ found: 'no_answer', ms: 0 });
  });
});

it('has no channel without a stream and its generation', () => {
  const streams = { hasActiveSubscriber, emitChunk };
  expect(createArtifactChannel({ streams, streamId: null, jobCreatedAt: 7 })).toBeUndefined();
  expect(createArtifactChannel({ streams, streamId: 'chat' })).toBeUndefined();
});
