import {
  ContentTypes,
  channelConfigSchema,
  CHANNEL_PREVIEW_MAX_CHARS,
} from 'librechat-data-provider';
import type { MessageContentComplex } from '@librechat/agents';
import { answerTasks, answerText, createAnswerPreview, joinAnswer } from './preview';
import { responseOutputText } from '~/agents/responses/segments';
import { createHandoffTitles } from './handoffs';

const text = (value: string): MessageContentComplex => ({ type: 'text', text: value });

describe('answerText', () => {
  const call: MessageContentComplex = {
    type: 'tool_call',
    tool_call: { id: 'call', name: 'search', args: '{}' },
  };

  it('starts a paragraph for text after a tool call, and only there', () => {
    expect(answerText([text('I will list the services.'), call, text('337')])).toBe(
      'I will list the services.\n\n337',
    );
    expect(answerText([text('One'), call, call, text('\nTwo')])).toBe('One\n\nTwo');
    expect(answerText([call, text('Only')])).toBe('Only');
    expect(answerText([text('Split by '), text('a citation')])).toBe('Split by a citation');
  });

  it('only ever grows while text arrives after a tool call', () => {
    const answer = '\n\n 337 services';
    let shown = answerText([text('Listing.'), call]);
    for (let end = 1; end <= answer.length; end++) {
      const next = answerText([text('Listing.'), call, text(answer.slice(0, end))]);
      expect(next.startsWith(shown)).toBe(true);
      shown = next;
    }
  });

  it('matches the text of the finished Response', () => {
    const message = (value: string, id: string) => ({
      type: 'message' as const,
      id,
      role: 'assistant' as const,
      status: 'completed' as const,
      content: [{ type: 'output_text' as const, text: value, annotations: [], logprobs: [] }],
    });
    const output = [message('Listing.', 'msg_1'), message('337', 'msg_2')];
    expect(responseOutputText({ output })).toBe(answerText([text('Listing.'), call, text('337')]));
    expect(joinAnswer(responseOutputText({ output: [output[0]] }), '337')).toBe(
      responseOutputText({ output }),
    );
  });

  it('joins only the text parts', () => {
    const parts: Array<MessageContentComplex | undefined> = [
      { type: 'think', think: 'private reasoning' },
      text('Hello'),
      undefined,
      text(' world'),
    ];
    expect(answerText(parts)).toBe('Hello world');
  });
});

describe('createAnswerPreview', () => {
  let clock = 0;
  const now = () => clock;
  beforeEach(() => {
    jest.useFakeTimers();
    clock = 0;
  });
  afterEach(() => {
    jest.useRealTimers();
  });
  /** Lets the write promise and its `finally` run. */
  const settle = async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  };
  const advance = async (ms: number) => {
    clock += ms;
    jest.advanceTimersByTime(ms);
    await settle();
  };

  it('publishes the generic title immediately and refreshes it without another model event', async () => {
    const seen: string[] = [];
    const titles = createHandoffTitles(
      { userId: 'viewer' },
      async () => new Map([['child', 'Writer 👩‍💻']]),
    );
    const preview = createAnswerPreview({
      intervalMs: 250,
      now,
      handoffName: titles.name,
      write: async (_text, _length, _activity, tasks) => {
        if (tasks) seen.push(tasks[0].name);
      },
    });
    preview.update([
      {
        type: ContentTypes.TOOL_CALL,
        tool_call: { id: 't', name: 'lc_transfer_to_child', args: '{}' },
      },
    ]);
    expect(seen).toEqual(['Agent']);
    await settle();
    await advance(250);
    expect(seen).toEqual(['Agent', 'Writer 👩‍💻']);
    preview.close();
  });

  it('reads distinct targets in one batch and keeps failed reads generic', async () => {
    const calls = new Map(
      ['first', 'second', 'first'].map((target, i) => {
        const id = String(i);
        return [id, { id, name: 'lc_transfer_to_' + target, arguments: '{}' }] as const;
      }),
    );
    const titles = createHandoffTitles({ userId: 'viewer' }, async (ids) =>
      ids.join(',') === 'first,second' ? new Map([['first', 'Writer']]) : new Map(),
    );
    expect((await titles.finish(calls))?.map((task) => task.name)).toEqual([
      'Writer',
      'Agent',
      'Writer',
    ]);
    const failed = createHandoffTitles({ userId: 'viewer' }, async () => {
      throw new Error('offline');
    });
    expect((await failed.finish(calls))?.map((task) => task.name)).toEqual([
      'Agent',
      'Agent',
      'Agent',
    ]);
  });

  it('shares one short deadline across all terminal name reads and ignores late names', async () => {
    let release!: (name: string) => void;
    const pending = new Promise<string>((resolve) => {
      release = resolve;
    });
    const titles = createHandoffTitles(
      { userId: 'viewer' },
      async () => new Map([['0', await pending]]),
      undefined,
      250,
    );
    const calls = new Map(
      Array.from({ length: 10 }, (_, index) => {
        const id = String(index);
        return [id, { id, name: 'lc_transfer_to_' + id, arguments: '{}' }] as const;
      }),
    );
    const done = titles.finish(calls);
    await advance(250);
    expect((await done)?.map((task) => task.name)).toEqual(Array(10).fill('Agent'));
    release('Late');
    await settle();
    expect(titles.name('0')).toBeUndefined();
  });

  const handoffs = (...targets: string[]) =>
    new Map(
      targets.map((target, i) => {
        const id = String(i);
        return [id, { id, name: 'lc_transfer_to_' + target, arguments: '{}' }] as const;
      }),
    );

  it('reads every name once more at the end, in one read that a later look repeats', async () => {
    let visible = new Map([
      ['loaded', 'Editor'],
      ['found', 'Writer'],
    ]);
    const reads: string[] = [];
    const titles = createHandoffTitles(
      { userId: 'viewer' },
      async (ids) => {
        reads.push(ids.join(','));
        return visible;
      },
      (id) => (id === 'loaded' ? 'Editor' : undefined),
    );
    expect(titles.name('loaded')).toBe('Editor');
    titles.name('found');
    await settle();
    expect(titles.name('found')).toBe('Writer');

    visible = new Map();
    const calls = handoffs('loaded', 'found');
    const names = async () => (await titles.finish(calls))?.map((task) => task.name);
    expect(await names()).toEqual(['Agent', 'Agent']);
    visible = new Map([['found', 'Writer']]);
    expect(await names()).toEqual(['Agent', 'Agent']);
    expect(reads).toEqual(['found', 'loaded,found']);
  });

  it.each(['fails', 'runs out of time'])(
    'shows only the names the run loaded when the last read %s',
    async (ending) => {
      let last = false;
      const titles = createHandoffTitles(
        { userId: 'viewer' },
        async () => {
          if (!last) return new Map([['found', 'Writer']]);
          if (ending === 'fails') throw new Error('offline');
          return new Promise<Map<string, string>>(() => {});
        },
        (id) => (id === 'loaded' ? 'Editor' : undefined),
        250,
      );
      titles.name('found');
      await settle();
      last = true;
      const done = titles.finish(handoffs('loaded', 'found'));
      await advance(250);
      expect((await done)?.map((task) => task.name)).toEqual(['Editor', 'Agent']);
    },
  );

  it('writes the first text at once, then at most once per interval, ending with the latest', async () => {
    const write = jest.fn(async () => {});
    const preview = createAnswerPreview({ intervalMs: 1000, write, now });
    const parts = [text('One')];
    preview.update(parts);
    await settle();
    expect(write).toHaveBeenLastCalledWith('One', 3, undefined);

    parts[0] = text('One two');
    preview.update(parts);
    await advance(300);
    parts[0] = text('One two three');
    preview.update(parts);
    await advance(300);
    expect(write).toHaveBeenCalledTimes(1);

    await advance(400);
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenLastCalledWith('One two three', 13, undefined);
  });

  it('writes nothing before there is text, and nothing when the text did not change', async () => {
    const write = jest.fn(async () => {});
    const preview = createAnswerPreview({ intervalMs: 1000, write, now });
    preview.update([]);
    preview.update([{ type: 'think', think: 'thinking' }]);
    await settle();
    expect(write).not.toHaveBeenCalled();

    preview.update([text('Same')]);
    await settle();
    await advance(2000);
    preview.update([text('Same')]);
    await advance(2000);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('writes what the run does once per change, before there is text', async () => {
    const write = jest.fn(async () => {});
    const preview = createAnswerPreview({ intervalMs: 1000, write, now });
    preview.report('thinking');
    await settle();
    expect(write).toHaveBeenLastCalledWith('', 0, 'thinking');
    for (let i = 0; i < 5; i++) {
      await advance(1000);
      preview.report('thinking');
    }
    expect(write).toHaveBeenCalledTimes(1);

    preview.report('writing');
    preview.update([text('First')]);
    await settle();
    await advance(1000);
    expect(write).toHaveBeenLastCalledWith('First', 5, 'writing');
  });

  it('never runs two writes at once', async () => {
    let release: () => void = () => {};
    const write = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const preview = createAnswerPreview({ intervalMs: 100, write, now });
    preview.update([text('A')]);
    await advance(500);
    preview.update([text('AB')]);
    await advance(500);
    expect(write).toHaveBeenCalledTimes(1);

    release();
    await settle();
    await advance(100);
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenLastCalledWith('AB', 2, undefined);
  });

  it('carries at most the preview limit and the full length', async () => {
    const write = jest.fn(async () => {});
    const preview = createAnswerPreview({ intervalMs: 1000, write, now });
    const long = 'x'.repeat(CHANNEL_PREVIEW_MAX_CHARS + 50);
    preview.update([text(long)]);
    await settle();
    expect(write).toHaveBeenCalledWith(
      long.slice(0, CHANNEL_PREVIEW_MAX_CHARS),
      long.length,
      undefined,
    );
  });

  it('starts with the text written before a pause, as a paragraph of its own', async () => {
    const write = jest.fn(async () => {});
    const preview = createAnswerPreview({ intervalMs: 1000, prefix: 'Before.', write, now });
    preview.update([text('After.')]);
    await settle();
    expect(write).toHaveBeenCalledWith('Before.\n\nAfter.', 15, undefined);
  });

  it('keeps going after a failed write and tries the same text again', async () => {
    const write = jest
      .fn<Promise<void>, [string, number]>()
      .mockRejectedValueOnce(new Error('store down'))
      .mockResolvedValue(undefined);
    const preview = createAnswerPreview({ intervalMs: 1000, write, now });
    preview.update([text('Kept')]);
    await settle();
    await advance(1000);
    preview.update([text('Kept')]);
    await settle();
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenLastCalledWith('Kept', 4, undefined);
  });
});

describe('closing a segment', () => {
  afterEach(() => {
    jest.useRealTimers();
  });
  it('drops a pending write once the segment ends, so a resumed segment is never overwritten', async () => {
    jest.useFakeTimers();
    let clock = 0;
    const write = jest.fn(async () => {});
    const paused = createAnswerPreview({ intervalMs: 1000, write, now: () => clock });
    paused.update([text('Before')]);
    await Promise.resolve();
    clock = 500;
    paused.update([text('Before the pause')]);
    paused.close();
    paused.update([text('Before the pause, late')]);
    clock = 2000;
    jest.advanceTimersByTime(2000);
    await Promise.resolve();
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenLastCalledWith('Before', 6, undefined);
  });
});

describe('channel preview settings', () => {
  it('shows the answer so far by default, written once a second', () => {
    expect(channelConfigSchema.parse({}).preview).toEqual({
      mode: 'auto',
      taskDisplayMode: 'timeline',
      intervalMs: 1000,
      appendsPerMinute: 60,
      startsPerMinute: 10,
      statusIntervalMs: 10_000,
    });
  });
  it('accepts the off switch and refuses an interval Slack could not keep up with', () => {
    expect(channelConfigSchema.parse({ preview: { mode: 'off' } }).preview.mode).toBe('off');
    expect(
      channelConfigSchema.parse({ preview: { taskDisplayMode: 'plan' } }).preview.taskDisplayMode,
    ).toBe('plan');
    expect(
      channelConfigSchema.parse({ preview: { taskDisplayMode: 'off' } }).preview.taskDisplayMode,
    ).toBe('off');
    expect(channelConfigSchema.safeParse({ preview: { taskDisplayMode: 'invalid' } }).success).toBe(
      false,
    );
    expect(channelConfigSchema.safeParse({ preview: { intervalMs: 100 } }).success).toBe(false);
    expect(channelConfigSchema.safeParse({ preview: { stream: true } }).success).toBe(false);
    expect(channelConfigSchema.safeParse({ preview: { mode: 'update' } }).success).toBe(false);
  });
});

describe('answerTasks', () => {
  it('waits for execution evidence before completing a transfer', () => {
    const call = (
      id: string,
      target: string,
      progress: number,
      runStepStatus?: string,
      output?: string,
    ) => ({
      type: ContentTypes.TOOL_CALL as const,
      tool_call: {
        id,
        name: `lc_transfer_to_${target}`,
        args: '{}',
        progress,
        runStepStatus,
        output,
      },
    });
    const names = new Map([
      ['writer', '  Team\nWriter '],
      ['unnamed', '  '],
    ]);
    const tasks = answerTasks(
      [
        call('starting', 'writer', 0),
        call('done', 'writer', 1),
        call(
          'missing',
          'unknown',
          1,
          'completed',
          'Error: Tool lc_transfer_to_unknown not found (tool_not_selected)\n Please fix your mistakes.',
        ),
        call('stopped', 'writer', 1, 'cancelled'),
        call('failed', 'unnamed', 1, 'failed'),
      ],
      (id) => names.get(id),
    );
    expect(tasks).toEqual([
      { id: 'starting', name: 'Team Writer', status: 'in_progress' },
      { id: 'done', name: 'Team Writer', status: 'in_progress' },
      { id: 'missing', name: 'Agent', status: 'error' },
      { id: 'stopped', name: 'Team Writer', status: 'error' },
      { id: 'failed', name: 'Agent', status: 'error' },
    ]);
  });

  it('projects sanitized tool names and statuses without leaking arguments or output', () => {
    const tasks = answerTasks([
      {
        type: ContentTypes.TOOL_CALL,
        tool_call: {
          id: 'tc-1',
          name: 'search_docs',
          args: '{"secret":"token-123"}',
          progress: 0.5,
        },
      },
      {
        type: ContentTypes.TOOL_CALL,
        tool_call: {
          id: 'tc-2',
          name: 'query_db',
          args: '{"sql":"SELECT password"}',
          output: 'sensitive-row',
          progress: 1,
        },
      },
      {
        type: ContentTypes.TOOL_CALL,
        tool_call: {
          id: 'tc-3',
          name: 'fetch_status',
          args: '{}',
          output: 'Error: tool call failed: upstream timeout',
          progress: 1,
        },
      },
    ]);
    expect(tasks).toEqual([
      { id: 'tc-1', name: 'search_docs', status: 'in_progress' },
      { id: 'tc-2', name: 'query_db', status: 'complete' },
      { id: 'tc-3', name: 'fetch_status', status: 'error' },
    ]);
    expect(JSON.stringify(tasks)).not.toMatch(/token-123|password|sensitive-row|upstream timeout/);
  });
});
