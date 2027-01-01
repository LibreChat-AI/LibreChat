import {
  buildTaskChunks,
  Previews,
  previewText,
  previewRefusal,
  PREVIEW_MAX_CHARS,
} from './preview';
import { SlackWriteError } from './slack';

it('refreshes a handoff title even when its status has not changed', () => {
  const task = { id: 'tc', name: 'Writer', status: 'in_progress' as const };
  const sent = buildTaskChunks([task], new Map(), 'timeline', false);
  const updated = buildTaskChunks(
    [{ ...task, name: 'Agent' }],
    new Map(sent.updates.map((item) => [item.id, item])),
    'timeline',
    false,
  );
  expect(updated.chunks).toEqual([
    { type: 'task_update', id: 'tc', title: 'Agent', status: 'in_progress' },
  ]);
});

describe('previewText', () => {
  const answers = [
    'Plain words that keep growing.',
    'Ask <@U123> or <!here> or <#C1|general> about it.',
    'Before the view\n```librechat-presentation\n{"blocks":[]}\n```\nafter',
    'Before the chart\n```visual\n{"v":1}\n```\nafter',
    'Not one:\n```visual-basic\nDim x\n```\n~~~ vi\n~~~\nand `one` more',
    'Inline `code` and a fence:\n```ts\nconst a = 1;\n```\nDone 🎉 here',
    'x'.repeat(PREVIEW_MAX_CHARS + 40),
  ];

  it.each(answers)('only ever adds text as the answer grows: %#', (answer) => {
    let shown = '';
    for (let end = 0; end <= answer.length; end++) {
      const next = previewText(answer.slice(0, end)).text;
      expect(next.startsWith(shown)).toBe(true);
      shown = next;
    }
  });

  it('breaks up mentions so a preview can never notify anyone', () => {
    const { text } = previewText('Ask <@U123>, <!channel> and <#C1> now');
    expect(text).not.toMatch(/<[@!#]/);
    expect(text).toContain('<\u200B@U123>');
  });

  it('waits for the next character after a trailing "<"', () => {
    expect(previewText('Ask <').text).toBe('Ask ');
  });

  it('stops before a formatted view with a note', () => {
    expect(previewText('Here:\n```librechat-presentation\n{"a":1}')).toEqual({
      text: 'Here:\n',
      note: '\n\n_Preparing a formatted view…_',
    });
    expect(previewText('Here:\n```librechat-pre').text).toBe('Here:\n');
    for (const opening of ['```visual\n', '~~~~ visual\n{"v"']) {
      expect(previewText(`Here:\n${opening}`)).toEqual({
        text: 'Here:\n',
        note: '\n\n_Preparing a formatted view…_',
      });
    }
    expect(previewText('Here:\n```visual')).toEqual({ text: 'Here:\n' });
    expect(previewText('Here:\n```visual-basic\nDim').text).toBe('Here:\n```visual-basic\nDim');
  });

  it('stops at the stream limit with a note, never splitting a character', () => {
    const long = previewText('a'.repeat(PREVIEW_MAX_CHARS - 1) + '🎉' + 'b');
    expect(long.text).toBe('a'.repeat(PREVIEW_MAX_CHARS - 1));
    expect(long.note).toContain('the full answer follows');
  });
});

describe('previewRefusal', () => {
  it.each([
    [
      new SlackWriteError('unknown', 0, '', 'not_allowed_token_type'),
      { kind: 'refused', reason: 'not_allowed_token_type' },
    ],
    [
      new SlackWriteError('permanent', 0, '', 'missing_scope'),
      { kind: 'refused', reason: 'missing_scope' },
    ],
    [
      new SlackWriteError('unknown', 0, '', 'platform_error'),
      { kind: 'refused', reason: 'platform_error' },
    ],
    [new SlackWriteError('permanent'), { kind: 'refused', reason: 'http_rejected' }],
    [new SlackWriteError('retryable', 12_000), { kind: 'deferred', retryAfterMs: 12_000 }],
    [new SlackWriteError('retryable', 0), { kind: 'deferred', retryAfterMs: 5000 }],
    [new SlackWriteError('unknown', 0, '', 'internal_error'), { kind: 'unknown' }],
    [new SlackWriteError('unknown'), { kind: 'unknown' }],
    [new Error('socket hang up'), { kind: 'unknown' }],
  ])('classifies %p', (error, expected) => {
    expect(previewRefusal(error)).toEqual(expected);
  });
});

describe('Previews', () => {
  it('limits calls per workspace and minute, and pauses after a rate limit', () => {
    const previews = new Previews();
    expect(previews.take('T1', 'start', 2, 0)).toBe(true);
    expect(previews.take('T1', 'start', 2, 1)).toBe(true);
    expect(previews.take('T1', 'start', 2, 2)).toBe(false);
    expect(previews.take('T2', 'start', 2, 2)).toBe(true);
    expect(previews.take('T1', 'append', 2, 3)).toBe(true);
    expect(previews.take('T1', 'start', 2, 60_001)).toBe(true);
    previews.pause('T1', 1000, 60_002);
    expect(previews.take('T1', 'append', 10, 64_000)).toBe(false);
    expect(previews.take('T1', 'append', 10, 65_003)).toBe(true);
  });

  it('shares the updates of a minute between the open streams of one workspace', () => {
    const previews = new Previews();
    const keep = (runId: string, team: string, closed = false) =>
      previews.keep(runId, {
        key: `C1:${runId}`,
        team,
        channel: 'C1',
        ts: runId,
        shown: '',
        startedAt: 0,
        lastWrite: 0,
        closed,
      });
    keep('1', 'T1');
    expect(previews.spacing('T1', 60)).toBe(1000);
    keep('2', 'T1');
    keep('3', 'T1', true);
    keep('4', 'T2');
    expect(previews.spacing('T1', 60)).toBe(2000);
    expect(previews.spacing('T2', 60)).toBe(1000);
  });

  it('remembers a refusal for an hour', () => {
    const previews = new Previews();
    previews.refuse('T1', 0);
    expect(previews.refusedBy('T1', 3_599_999)).toBe(true);
    expect(previews.refusedBy('T2', 1)).toBe(false);
    expect(previews.refusedBy('T1', 3_600_000)).toBe(false);
  });

  it('forgets a stream nobody used for 15 minutes', () => {
    const previews = new Previews();
    previews.keep('run', {
      key: 'C1:1.1',
      team: 'T1',
      channel: 'C1',
      ts: '1.1',
      shown: '',
      startedAt: 0,
      lastWrite: 0,
      closed: false,
    });
    expect(previews.stream('run', 900_000)).toBeDefined();
    expect(previews.stream('run', 900_001)).toBeUndefined();
  });
});
