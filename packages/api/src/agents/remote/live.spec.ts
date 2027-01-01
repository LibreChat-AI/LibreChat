import { assistantTextProtectionSchema } from 'librechat-data-provider';
import type { TCustomConfig, TLiveAnswerConfig } from 'librechat-data-provider';
import type { Response } from 'express';
import type { AssistantReplayFrame } from '~/protection/assistant';
import type { SseStreamTelemetry } from '~/telemetry/stream';
import type { GenerationJob } from '~/types/stream';
import type { LiveAnswerManager } from './live';
import type { ServerRequest } from '~/types';
import { createReplayWriter } from '~/stream/replay';
import { createLiveAnswer } from './live';

type Emitted = { event: string; data: Record<string, unknown> };

function setup(limits?: Partial<TLiveAnswerConfig>) {
  const events: Emitted[] = [];
  const manager: jest.Mocked<LiveAnswerManager> = {
    setContentParts: jest.fn(),
    flushCoalescedStreamBuffers: jest.fn(),
    releaseContentParts: jest.fn(),
    emitChunk: jest.fn(async (_id, event) => {
      events.push(JSON.parse(JSON.stringify(event)) as Emitted);
    }),
  };
  const open = (runId = 'run-1') => {
    const live = createLiveAnswer({ manager, runId, createdAt: 1 });
    live.limit(limits);
    live.open();
    return live;
  };
  return { events, manager, open };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const text = (value: string) => ({
  id: 'step_1',
  delta: { content: [{ type: 'text', text: value }] },
});
const messageStep = {
  id: 'step_1',
  index: 0,
  stepDetails: { type: 'message_creation', message_creation: { message_id: 'msg_1' } },
};
const toolStep = {
  id: 'step_2',
  index: 1,
  stepDetails: { type: 'tool_calls', tool_calls: [{ id: 'call_1', name: 'search', args: '' }] },
};
const args = (value: string) => ({
  id: 'step_2',
  delta: { type: 'tool_calls', tool_calls: [{ index: 0, args: value }] },
});

describe('createLiveAnswer', () => {
  it('keeps nothing before it is opened', async () => {
    const { events, manager } = setup();
    const live = createLiveAnswer({ manager, runId: 'run-1', createdAt: 1 });
    live.write('on_message_delta', text('Hello'));
    live.release();
    await flush();
    expect(events).toEqual([]);
  });

  it('joins the text and the arguments of one step until a page follows', async () => {
    const { events, open } = setup();
    const live = open();
    live.write('on_run_step', messageStep);
    for (const piece of ['Hel', 'lo', ' you']) live.write('on_message_delta', text(piece));
    live.write('on_run_step', toolStep);
    for (const piece of ['{"q":', '"cats"', '}']) live.write('on_run_step_delta', args(piece));
    expect(events).toEqual([]);
    live.release();
    await flush();
    expect(events.map(({ event }) => event)).toEqual([
      'on_run_step',
      'on_message_delta',
      'on_run_step',
      'on_run_step_delta',
    ]);
    expect(events[1].data).toEqual(text('Hello you'));
    expect(events[3].data).toEqual(args('{"q":"cats"}'));
  });

  it('joins a long text into several events, without a change to it', async () => {
    const { events, open } = setup();
    const live = open();
    /** Its halves come in two pieces, one of them at the end of an event. */
    const [high, low] = '😀'.split('');
    const pieces = Array.from({ length: 5_000 }, (_, i) => (i % 2 === 0 ? `a${high}` : `${low}b`));
    for (const piece of pieces) live.write('on_message_delta', text(piece));
    live.release();
    await flush();
    const written = events.map(({ data }) => data as ReturnType<typeof text>);
    expect(written.length).toBeGreaterThan(1);
    expect(written.length).toBeLessThan(5);
    expect(written.map(({ delta }) => delta.content[0].text).join('')).toBe(pieces.join(''));
  });

  it('keeps a step as it was when it came', async () => {
    const { events, open } = setup();
    const live = open();
    const own = structuredClone(toolStep) as typeof toolStep & { status?: string };
    live.write('on_run_step', own);
    own.status = 'completed';
    live.release();
    await flush();
    expect(events[0].data).not.toHaveProperty('status');
  });

  it('leaves out the signed blocks of reasoning', async () => {
    const { events, open } = setup();
    const live = open();
    live.release();
    live.write('on_reasoning_delta', {
      id: 'step_1',
      delta: {
        content: [{ type: 'think', think: 'Hm', provider_replay: [{ signature: 'signed' }] }],
      },
    });
    await flush();
    expect(JSON.stringify(events)).toContain('Hm');
    expect(JSON.stringify(events)).not.toContain('signed');
  });

  it('hides the text of agents before the last one where the agent says so', async () => {
    const { events, open } = setup();
    const live = open();
    const first = {
      hide_sequential_outputs: true,
      last_agent_id: 'agent_b',
      langgraph_node: 'agent=agent_a',
    };
    live.release();
    live.write('on_run_step', messageStep, first);
    live.write('on_message_delta', text('hidden'), first);
    live.write('on_run_step', toolStep, first);
    live.write('on_message_delta', text('shown'), { ...first, langgraph_node: 'agent=agent_b' });
    await flush();
    expect(events.map(({ event }) => event)).toEqual(['on_run_step', 'on_message_delta']);
    expect(JSON.stringify(events)).not.toContain('hidden');
  });

  it('drops what it kept past the limit of a run, and the run does not notice', async () => {
    const { events, manager, open } = setup({ maxRunChars: 1_000 });
    const live = open();
    live.write('on_message_delta', text('x'.repeat(700)));
    expect(() => live.write('on_message_delta', text('x'.repeat(200)))).not.toThrow();
    live.release();
    live.write('on_message_delta', text('late'));
    await flush();
    expect(events).toEqual([]);
    expect(manager.setContentParts).not.toHaveBeenCalled();
  });

  it('counts all runs of a server together and gives back what a closed one held', async () => {
    const { events, open } = setup({ maxTotalChars: 1_000 });
    const first = open('run-1');
    first.write('on_message_delta', text('x'.repeat(700)));
    const second = open('run-2');
    second.write('on_message_delta', text('y'.repeat(700)));
    second.release();
    await flush();
    expect(events).toEqual([]);
    first.close();
    const third = open('run-3');
    third.write('on_message_delta', text('z'.repeat(700)));
    third.release();
    await flush();
    expect(events).toHaveLength(1);
  });

  it('keeps nothing with a limit of 0', async () => {
    const { events, open } = setup({ maxRunChars: 0 });
    const live = open();
    live.write('on_message_delta', text('Hello'));
    live.release();
    await flush();
    expect(events).toEqual([]);
  });

  it('stops after a failed write', async () => {
    const { manager, open } = setup();
    manager.emitChunk.mockRejectedValue(new Error('no connection'));
    const live = open();
    live.write('on_run_step', messageStep);
    live.write('on_message_delta', text('Hello'));
    live.release();
    await flush();
    live.write('on_message_delta', text(' again'));
    await flush();
    expect(manager.emitChunk).toHaveBeenCalledTimes(1);
  });

  it('does not hold up a pause when the store does not answer', async () => {
    jest.useFakeTimers();
    try {
      const { manager, open } = setup({ pauseWriteMs: 5_000 });
      manager.emitChunk.mockReturnValue(new Promise<void>(() => undefined));
      const live = open();
      live.write('on_message_delta', text('Hello'));
      let isOver = false;
      const flushed = live.flush().then(() => {
        isOver = true;
      });
      await jest.advanceTimersByTimeAsync(4_900);
      expect(isOver).toBe(false);
      await jest.advanceTimersByTimeAsync(100);
      await flushed;
    } finally {
      jest.useRealTimers();
    }
  });

  it('shows nothing after a pause when the call it paused at was not written', async () => {
    const { events, open } = setup();
    const live = open();
    live.seed({ content: [{ type: 'text', text: 'Half of' }], steps: [] });
    live.release();
    live.write('on_run_step_completed', {
      result: { id: 'step_2', index: 1, type: 'tool_call', tool_call: { id: 'call_1' } },
    });
    live.write('on_run_step', { ...messageStep, id: 'step_3', index: 2 });
    await flush();
    expect(events).toEqual([]);
  });

  it('stops when the store does not keep up, without waiting for it', () => {
    const { manager, open } = setup({ maxRunChars: 1_000 });
    manager.emitChunk.mockReturnValue(new Promise<void>(() => undefined));
    const live = open();
    live.release();
    for (let i = 0; i < 100; i++) live.write('on_message_delta', text('x'.repeat(100)));
    expect(manager.emitChunk).toHaveBeenCalledTimes(1);
  });
});

describe('the output filter on the stream of an API run', () => {
  const written = async (outputProtection?: TCustomConfig['outputProtection']) => {
    const { events, open } = setup();
    const live = open();
    live.release();
    live.write('on_run_step', messageStep);
    live.write('on_message_delta', text('ANSWER'));
    live.write('on_run_step', { ...messageStep, id: 'step_3', index: 2 });
    live.write('on_reasoning_delta', {
      id: 'step_3',
      delta: { content: [{ type: 'think', think: 'REASONING' }] },
    });
    live.write('on_run_step', toolStep);
    live.write('on_run_step_completed', {
      result: { id: 'step_2', index: 1, tool_call: { id: 'call_1', output: 'RESULT' } },
    });
    await flush();
    let sent = '';
    const res = {
      writableEnded: false,
      writableLength: 0,
      write: (chunk: string) => (sent += chunk),
      end: () => undefined,
    } as unknown as Response;
    /** As the route `/chat/stream/:streamId` writes to a page, for this run as for a web chat. */
    const write = createReplayWriter(
      {
        user: { id: 'user-1' },
        config: { config: { outputProtection } },
      } as unknown as ServerRequest,
      res,
      {
        streamId: 'run-1',
        createdAt: 1,
        metadata: { userId: 'user-1', writesChat: true },
      } as unknown as GenerationJob,
      { recordWrite: () => undefined } as unknown as SseStreamTelemetry,
      2,
    );
    for (const event of events) write(event as unknown as AssistantReplayFrame);
    return sent;
  };

  it('sends the text, the reasoning and the results without a filter', async () => {
    const sent = await written();
    for (const word of ['ANSWER', 'REASONING', 'RESULT']) expect(sent).toContain(word);
  });

  it('sends none of them with one', async () => {
    const sent = await written({
      version: 1,
      assistantText: assistantTextProtectionSchema.parse({
        starterPatterns: ['sk_prefix'],
        timeoutMs: 1_000,
      }),
    });
    expect(sent).toBe('');
  });
});
