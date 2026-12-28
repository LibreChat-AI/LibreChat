import { createContentAggregator } from '@librechat/agents';
import type { Agents } from 'librechat-data-provider';
import type { ServerSentEvent } from '~/types';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { argsFor, first, open, piece, settle, writtenArgs } from './helpers/toolArgs';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';

type AggregatedEvent = Parameters<
  ReturnType<typeof createContentAggregator>['aggregateContent']
>[0];

const STREAM = 'conversation-1';

describe('arguments of a call that is still being written (memory store)', () => {
  let manager: GenerationJobManagerClass;
  let aggregator: ReturnType<typeof createContentAggregator>;

  beforeEach(async () => {
    manager = new GenerationJobManagerClass();
    manager.configure({
      jobStore: new InMemoryJobStore({ ttlAfterComplete: 60000 }),
      eventTransport: new InMemoryEventTransport(),
      isRedis: false,
    });
    manager.initialize();
    await manager.createJob(STREAM, 'user-1');
    aggregator = createContentAggregator();
    manager.setContentParts(STREAM, aggregator.contentParts as Agents.MessageContentComplex[]);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await manager.destroy();
  });

  /** The order the run's own handlers use: fold into the content, then emit. */
  const emit = async (...events: ServerSentEvent[]): Promise<void> => {
    for (const event of events) {
      aggregator.aggregateContent(event as unknown as AggregatedEvent);
      await manager.emitChunk(STREAM, event);
    }
  };

  async function join() {
    const live: ServerSentEvent[] = [];
    const { subscription, resumeState, pendingEvents } = await manager.subscribeWithResume(
      STREAM,
      (event) => live.push(event),
    );
    const frame = JSON.parse(JSON.stringify({ resumeState, pendingEvents }));
    subscription?.activate();
    return { live, frame };
  }

  test('a reader who joins in the middle of a call has its text so far', async () => {
    await emit(open('a', 0), first('a'), piece('a', '{"title":"Garden '));
    const { live, frame } = await join();
    expect(writtenArgs(frame, 'a')).toBe('{"title":"Garden ');
    await emit(piece('a', 'report"}'));
    expect(argsFor({ live, frame }, 'a')).toBe('{"title":"Garden report"}');
  });

  test('two calls written at once keep their own text', async () => {
    await emit(open('a', 0), first('a'), piece('a', '{"title":"One'));
    await emit(open('b', 1), first('b'), piece('b', '{"title":"Two'), piece('a', ' and'));
    const reader = await join();
    await emit(piece('b', '"}'), piece('a', ' only"}'));
    expect(argsFor(reader, 'a')).toBe('{"title":"One and only"}');
    expect(argsFor(reader, 'b')).toBe('{"title":"Two"}');
  });

  test('a call can be joined at any point of its text', async () => {
    const args = JSON.stringify({ title: 'Quote " \\ line\n, é and 🌱' }).replace('é', '\\u00e9');
    await emit(open('a', 0), first('a'));
    const readers = [];
    for (const unit of args.split('')) {
      readers.push(await join());
      await emit(piece('a', unit));
    }
    expect(readers.map((reader) => argsFor(reader, 'a'))).toEqual(readers.map(() => args));
  });

  test('a chunk written while a reader joins reaches it once', async () => {
    await emit(open('a', 0), first('a'), piece('a', '1'));
    const getResumeState = manager.getResumeState.bind(manager);
    const pending = ['2', '3'];
    jest.spyOn(manager, 'getResumeState').mockImplementation(async (...args) => {
      const state = await getResumeState(...args);
      const next = pending.shift();
      if (next != null) {
        await emit(piece('a', next));
      }
      return state;
    });
    const reader = await join();
    await emit(piece('a', '4'));
    expect(pending).toEqual([]);
    expect(argsFor(reader, 'a')).toBe('1234');
  });

  test('a call that runs shows what was written, a finished one what it was called with', async () => {
    await emit(open('a', 0), first('a'), piece('a', '{"title":"Plan"}'));
    expect(writtenArgs((await join()).frame, 'a')).toBe('{"title":"Plan"}');
    await emit(settle('a', '{"title":"Plan","kind":"html"}'));
    expect(writtenArgs((await join()).frame, 'a')).toBe('{"title":"Plan","kind":"html"}');
  });

  test('unfinished text stays out of the content that is saved, stopped or resumed from', async () => {
    await emit(open('a', 0), first('a'), piece('a', '{"title":"Gar'));
    const { frame } = await join();
    expect(writtenArgs(frame, 'a')).toBe('{"title":"Gar');

    const host = JSON.stringify(aggregator.contentParts);
    expect(host).toContain('create_artifact');
    expect(host).not.toContain('Gar');
    expect(JSON.stringify(await manager.getResumeState(STREAM))).not.toContain('Gar');
    const stopped = await manager.abortJob(STREAM);
    expect(JSON.stringify(stopped.content)).toBe(host);
  });
});
