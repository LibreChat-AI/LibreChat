import { StepEvents } from 'librechat-data-provider';
import type { ToolProgressEvent } from 'librechat-data-provider';
import { createToolProgressEmitter, createToolProgressReporter } from './progress';

function setup(mayShow: (message: string) => boolean = () => true) {
  const sent: ToolProgressEvent[] = [];
  const reporter = createToolProgressReporter({
    toolCallId: 'call-1',
    runId: 'run-1',
    mayShow,
    emit: (event) => sent.push(event),
  });
  return { sent, ...reporter };
}

describe('createToolProgressReporter', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('sends the first report at once, then the latest one each second', () => {
    const { sent, report } = setup();
    for (let progress = 1; progress <= 50; progress++) report({ progress, total: 50 });
    expect(sent).toEqual([{ tool_call_id: 'call-1', runId: 'run-1', progress: 1, total: 50 }]);

    jest.advanceTimersByTime(999);
    expect(sent).toHaveLength(1);
    jest.advanceTimersByTime(1);
    expect(sent).toHaveLength(2);
    expect(sent[1].progress).toBe(50);

    jest.advanceTimersByTime(10_000);
    expect(sent).toHaveLength(2);
    report({ progress: 51 });
    expect(sent).toHaveLength(3);
  });

  it('sends nothing after the call has ended', () => {
    const { sent, report, stop } = setup();
    report({ progress: 1 });
    report({ progress: 2 });
    stop();
    report({ progress: 3 });
    jest.advanceTimersByTime(10_000);
    expect(sent).toHaveLength(1);
  });

  it('makes one line of plain text out of the message', () => {
    const { sent, report } = setup();
    report({ progress: 1, message: ' Reading\n\n\u202egnp.exe\u0007  now\t' });
    expect(sent[0].message).toBe('Reading gnp.exe now');
  });

  it('cuts a long message and never half of a character', () => {
    const { sent, report } = setup();
    report({ progress: 1, message: `${'a'.repeat(299)}😀${'b'.repeat(9_000)}` });
    expect(sent[0].message).toBe(`${'a'.repeat(299)}…`);
  });

  it('leaves out a message that is empty or that the filters block, but not the numbers', () => {
    const { sent, report } = setup((message) => !message.includes('secret'));
    report({ progress: 1, total: 3, message: '\n' });
    jest.advanceTimersByTime(1000);
    report({ progress: 2, total: 3, message: 'the secret' });
    expect(sent).toEqual([
      { tool_call_id: 'call-1', runId: 'run-1', progress: 1, total: 3 },
      { tool_call_id: 'call-1', runId: 'run-1', progress: 2, total: 3 },
    ]);
  });

  it('lets the filters read the whole message, not what is left after the cut', () => {
    const { sent, report } = setup((message) => !/219-09-9999|project alpha|KEY\n/.test(message));
    const blocked = [
      `${'a'.repeat(289)} 219-09-9999`,
      `${'a'.repeat(5000)} 219-09-9999`,
      'project\nalpha',
      'KEY\nabc',
    ];
    for (const message of blocked) {
      report({ progress: 1, message });
      jest.advanceTimersByTime(1000);
    }
    expect(sent).toHaveLength(blocked.length);
    for (const event of sent) expect(event).not.toHaveProperty('message');
  });

  it('leaves out a message that is too long to be a line about progress', () => {
    const { sent, report } = setup();
    report({ progress: 1, message: 'a'.repeat(10_001) });
    expect(sent[0]).not.toHaveProperty('message');
  });

  it('never throws', () => {
    const { report } = createToolProgressReporter({
      toolCallId: 'call-1',
      mayShow: () => true,
      emit: () => {
        throw new Error('gone');
      },
    });
    expect(() => report({ progress: 1 })).not.toThrow();
    expect(() => jest.advanceTimersByTime(5000)).not.toThrow();
  });
});

describe('createToolProgressEmitter', () => {
  const data: ToolProgressEvent = { tool_call_id: 'call-1', progress: 1 };

  it('sends to the job that the run belongs to, and survives a stream that is gone', async () => {
    const emitChunk = jest.fn().mockRejectedValue(new Error('gone'));
    createToolProgressEmitter({ streamId: 's', jobCreatedAt: 7, streams: { emitChunk } })?.(data);
    expect(emitChunk).toHaveBeenCalledWith(
      's',
      { event: StepEvents.ON_TOOL_PROGRESS, data },
      { expectedCreatedAt: 7 },
    );
    await Promise.resolve();
  });

  it('does not exist without a stream', () => {
    expect(
      createToolProgressEmitter({ streamId: null, streams: { emitChunk: jest.fn() } }),
    ).toBeUndefined();
  });
});
