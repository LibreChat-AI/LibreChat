import { logger } from '@librechat/data-schemas';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { EventHandler } from '@librechat/agents';
import type { UsageMetadata } from '~/stream/interfaces/IJobStore';
import type { UsageChargerParams } from './charger';
import { createUsageCharger } from './charger';
import { getCollectedTotals } from './usage';

const call = (output_tokens: number, usage_type?: UsageMetadata['usage_type']): UsageMetadata => ({
  input_tokens: 10,
  output_tokens,
  ...(usage_type && { usage_type }),
});

/** A charger whose writes end when the test says so. */
function open(signal?: AbortSignal) {
  const collectedUsage: UsageMetadata[] = [];
  const writes: { usage: UsageMetadata[]; context: string; end: (error?: Error) => void }[] = [];
  const record: UsageChargerParams['record'] = (usage, context) =>
    new Promise<void>((resolve, reject) => {
      const end = (error?: Error) => (error ? reject(error) : resolve());
      writes.push({ usage, context, end });
    });
  const charger = createUsageCharger({ collectedUsage, signal, record });
  const add = (...usage: UsageMetadata[]) => {
    collectedUsage.push(...usage);
    charger.charge();
  };
  return { add, charger, collectedUsage, writes };
}

const turn = () => new Promise((resolve) => setImmediate(resolve));

describe('getCollectedTotals', () => {
  const growing = [
    [31596, 151],
    [35368, 150],
    [58362, 295],
    [112604, 193],
    [257440, 2217],
  ];
  it.each<[string, UsageMetadata[], number, number]>([
    [
      'the first prompt and all output of calls whose context grows',
      growing.map(([input_tokens, output_tokens]) => ({ input_tokens, output_tokens })),
      31596,
      3006,
    ],
    [
      'the output of parallel agents, also when a later one has a shorter prompt',
      [
        { input_tokens: 200, output_tokens: 100 },
        { input_tokens: 50, output_tokens: 30 },
      ],
      200,
      130,
    ],
    [
      'a prompt with the part that was written to a cache',
      [
        {
          input_tokens: 788,
          output_tokens: 163,
          input_token_details: { cache_read: 0, cache_creation: 30808 },
        },
      ],
      31596,
      163,
    ],
  ])('counts %s', (_what, usage, input_tokens, output_tokens) => {
    expect(getCollectedTotals(usage)).toEqual({ input_tokens, output_tokens });
  });
});

describe('createUsageCharger', () => {
  let error: jest.SpyInstance;
  beforeEach(() => {
    error = jest.spyOn(logger, 'error').mockImplementation(() => logger);
  });
  afterEach(() => error.mockRestore());

  it('charges a call when it ends, and nothing more at the end of a run of one call', async () => {
    const { add, charger, writes } = open();
    const only = call(5);
    add(only);
    expect(writes.map(({ usage }) => usage)).toEqual([[only]]);
    writes[0].end();
    await expect(charger.settle(false)).resolves.toEqual({ input_tokens: 10, output_tokens: 5 });
    expect(writes).toHaveLength(1);
  });

  it('charges the calls that end during a write together, each once and in order', async () => {
    const { add, charger, collectedUsage, writes } = open();
    const calls = [call(1), call(2), call(3), call(4)];
    add(calls[0]);
    add(calls[1]);
    add(calls[2]);
    expect(writes).toHaveLength(1);
    writes[0].end();
    await turn();
    expect(writes).toHaveLength(2);
    writes[1].end();
    await turn();
    add(calls[3]);
    writes[2].end();
    await charger.settle(false);
    expect(writes.map(({ usage }) => usage)).toEqual([
      [calls[0]],
      [calls[1], calls[2]],
      [calls[3]],
    ]);
    expect(collectedUsage).toEqual(calls);
  });

  it('waits at the end for a write that is under way, then charges the rest', async () => {
    const { add, charger, collectedUsage, writes } = open();
    add(call(1));
    collectedUsage.push(call(2));
    let settled = false;
    const end = charger.settle(false).then(() => (settled = true));
    await turn();
    expect(settled).toBe(false);
    writes[0].end();
    await turn();
    expect(settled).toBe(false);
    writes[1].end();
    await end;
    expect(writes).toHaveLength(2);
  });

  it('does not send a charge again whose answer was lost, and goes on', async () => {
    const { add, charger, writes } = open();
    add(call(1));
    writes[0].end(new Error('the prompt of user@example.com'));
    await turn();
    add(call(2));
    writes[1].end();
    await expect(charger.settle(false)).resolves.toEqual({ input_tokens: 10, output_tokens: 3 });
    expect(writes.map(({ usage }) => usage)).toEqual([[call(1)], [call(2)]]);
    expect(error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(error.mock.calls)).not.toContain('user@example.com');
  });

  it('goes on charging after a write that failed before it began', async () => {
    const collectedUsage = [call(1)];
    const record = jest
      .fn(async () => undefined)
      .mockImplementationOnce(() => {
        throw new Error('no settings');
      });
    const charger = createUsageCharger({ collectedUsage, record });
    charger.charge();
    await turn();
    collectedUsage.push(call(2));
    await charger.settle(false);
    expect(record.mock.calls).toEqual([
      [[call(1)], 'message'],
      [[call(2)], 'message'],
    ]);
  });

  it('marks what is charged after a stop, and only that', async () => {
    const controller = new AbortController();
    const { add, charger, collectedUsage, writes } = open(controller.signal);
    add(call(1));
    writes[0].end();
    await turn();
    controller.abort();
    collectedUsage.push(call(2));
    const end = charger.settle(true);
    writes[1].end();
    await end;
    expect(writes.map(({ context }) => context)).toEqual(['message', 'abort']);
    await charger.settle(true);
    expect(writes).toHaveLength(2);
  });

  it('charges in the context of its run, wherever a call ends', async () => {
    const run = new AsyncLocalStorage<string>();
    const seen: (string | undefined)[] = [];
    const collectedUsage: UsageMetadata[] = [];
    const charger = run.run('the run', () =>
      createUsageCharger({
        collectedUsage,
        record: async () => seen.push(run.getStore()),
      }),
    );
    collectedUsage.push(call(1));
    run.run('a subagent', charger.charge);
    await charger.settle(false);
    expect(seen).toEqual(['the run']);
  });

  it('charges after a model call was handled, also one whose handler fails', async () => {
    const { charger, collectedUsage, writes } = open();
    const other = { handle: jest.fn() };
    const handlers = charger.handlers<Record<string, EventHandler>>({
      on_message_delta: other,
      on_chat_model_end: {
        handle: async () => {
          await turn();
          collectedUsage.push(call(1));
          throw new Error('refused');
        },
      },
    });
    expect(handlers.on_message_delta).toBe(other);
    const handled = handlers.on_chat_model_end.handle('on_chat_model_end', {});
    expect(writes).toHaveLength(0);
    await expect(handled).rejects.toThrow('refused');
    expect(writes).toHaveLength(1);
  });

  it('charges a subagent call, and leaves it out of what the message says', async () => {
    const { charger, collectedUsage, writes } = open();
    const sink = charger.sink((usage: UsageMetadata) => void collectedUsage.push(usage));
    void sink(call(7, 'subagent'));
    writes[0].end();
    collectedUsage.push(call(3), call(2, 'summarization'), call(9, 'sequential'));
    const end = charger.settle(false);
    await turn();
    writes[1].end();
    await expect(end).resolves.toEqual({ input_tokens: 10, output_tokens: 5 });
  });

  it('has nothing to charge or to say about a run without calls', async () => {
    const { charger, writes } = open();
    await expect(charger.settle(false)).resolves.toBeUndefined();
    expect(writes).toHaveLength(0);
  });
});
