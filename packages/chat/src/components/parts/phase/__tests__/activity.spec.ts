import { Tools, ContentTypes } from 'librechat-data-provider';
import type { TMessageContentParts } from 'librechat-data-provider';
import type { TranslationKeys } from '@librechat/client';
import type { TOptions } from 'i18next';
import { getFailedLines, getLiveActivity, getStandardToolCall } from '../activity';
import { firstErrorLine } from '../../../../core/parts/output';
import { getToolMeta } from '../../../../core/parts/outcome';

const localize = (key: TranslationKeys, values?: TOptions): string =>
  key === 'com_ui_failed_subject' ? `Failed: ${String(values?.[0])}` : key;

const toPart = (call: Record<string, unknown>, id: string): TMessageContentParts =>
  ({
    type: ContentTypes.TOOL_CALL,
    [ContentTypes.TOOL_CALL]: { id, args: '{}', type: 'tool_call', progress: 1, ...call },
  }) as unknown as TMessageContentParts;

describe('firstErrorLine', () => {
  it('strips the tool-call error prefix and keeps the first line', () => {
    expect(
      firstErrorLine('Error: tool call failed: HTTP 429 from github.com\nretry after 60'),
    ).toBe('HTTP 429 from github.com');
  });

  it('strips the generic processing prefix', () => {
    expect(firstErrorLine('Error processing tool: disk full')).toBe('disk full');
  });

  it('strips a bare error prefix such as schema-validation feedback', () => {
    expect(
      firstErrorLine(
        'Error: Tool "slow_echo" input failed schema validation.\n Please fix your mistakes.',
      ),
    ).toBe('Tool "slow_echo" input failed schema validation.');
  });

  it('is empty for no output or output that is not an error', () => {
    expect(firstErrorLine(undefined)).toBe('');
    expect(firstErrorLine('')).toBe('');
    expect(firstErrorLine('{"background_task_id":"bg1","status":"running"}')).toBe('');
  });
});

describe('getFailedLines', () => {
  it('lists every failed call in order with its row label and first error line', () => {
    const parts = [
      toPart({ name: 'lookup', output: 'rows' }, 'ok'),
      toPart(
        {
          name: 'fetch_page',
          args: { intent: 'Read a page', url: 'https://x' },
          output: 'Error: tool call failed: HTTP 429\nmore',
        },
        'f1',
      ),
      undefined,
      toPart({ name: 'lookup', output: 'rows', runStepStatus: 'failed' }, 'f2'),
    ];
    expect(getFailedLines(parts, localize, [])).toEqual([
      { text: 'Failed: Read a page', detail: 'HTTP 429', iconName: 'fetch_page' },
      /** Failed by its run step, with ordinary output: no line of it is the reason. */
      { text: 'Failed: lookup', detail: '', iconName: 'lookup' },
    ]);
  });

  it('records a host close time for a failed tool step', () => {
    const failedAt = Date.now() - 60_000;
    expect(
      getFailedLines(
        [toPart({ name: 'lookup', runStepStatus: 'failed', runStepClosedAt: failedAt }, 'failed')],
        localize,
        [],
      ),
    ).toEqual([{ text: 'Failed: lookup', detail: '', iconName: 'lookup', failedAt }]);
  });

  it('uses a detached task settlement time instead of the earlier dispatch time', () => {
    const settledAt = new Date();
    const call = toPart(
      {
        name: 'lookup',
        output: 'Error: tool call failed: timed out',
        runStepClosedAt: Date.now() - 120_000,
        backgrounded: true,
        backgroundTask: { settledAt },
      },
      'detached',
    );
    expect(getFailedLines([call], localize, [])[0].failedAt).toBe(settledAt);
    const withoutReceipt = toPart(
      {
        name: 'lookup',
        output: 'Error: tool call failed: timed out',
        backgrounded: true,
        runStepClosedAt: Date.now() - 120_000,
      },
      'pending',
    );
    expect(getFailedLines([withoutReceipt], localize, [])[0].failedAt).toBeUndefined();
  });

  it('is empty when nothing failed', () => {
    expect(
      getFailedLines([toPart({ name: 'lookup', output: 'rows' }, 'ok')], localize, []),
    ).toEqual([]);
  });
});

describe('getLiveActivity commentary', () => {
  const line = (text: string) =>
    getLiveActivity([{ type: ContentTypes.TEXT, text }], localize, []).text;

  it.each([
    ['a citation', 'The docs confirm it.\ue202turn0search2 Reading on.'],
    ['an escaped citation', 'The docs confirm it.\\ue202turn0search2 Reading on.'],
    ['a resource', 'The docs confirm it. \\ui{a} Reading on.'],
  ])('leaves out the marker of %s', (_name, text) => {
    expect(line(text)).toBe('The docs confirm it. Reading on.');
  });

  it.each(['\\ui{a', '\\ue202turn0sea', '\ue202tur'])('holds back %j while it arrives', (tail) => {
    expect(line(`Reading on. ${tail}`)).toBe('Reading on.');
  });

  it('keeps a marker in code, and text that only looks like one', () => {
    const text = 'Write `\\ui{a}` or `\\ue202turn0search0`, as in turn0search0.';
    expect(line(text)).toBe(text);
  });
});

describe('dispatcher calls in tool headers', () => {
  it('names a completed call after the tool it ran', () => {
    const part = toPart(
      {
        name: 'call_tool',
        args: '{"name":"web_search","arguments":"{\\"query\\":\\"news\\"}"}',
        output: 'done',
        dispatched: { name: Tools.web_search, args: '{"query":"news"}' },
      },
      'call_1',
    );
    expect(getStandardToolCall(part)).toMatchObject({
      name: Tools.web_search,
      args: '{"query":"news"}',
    });
    expect(getToolMeta(part)).toMatchObject({ name: Tools.web_search, hasOutput: true });
  });
});

describe('getLiveActivity reasoning preview', () => {
  /** The collapsed header's line for a span that is one streaming thought. */
  const preview = (think: string): string =>
    getLiveActivity(
      [{ type: ContentTypes.THINK, think } as unknown as TMessageContentParts],
      localize,
      [],
    ).text;

  it('names the thought by its generated label once one lands, open or collapsed', () => {
    const thought = {
      type: ContentTypes.THINK,
      think: 'Here is my plan:\n1. Check the refs.\n5.',
      reasoning_label: ' Planning the fix ',
    } as unknown as TMessageContentParts;
    expect(getLiveActivity([thought], localize, []).text).toBe('Planning the fix');
    expect(getLiveActivity([thought], localize, [], undefined, true).text).toBe('Planning the fix');
  });

  it('never shows a list ordinal as the sentence', () => {
    const plan = 'Here is my plan:\n1. Check the refs.\n2. Compare the ordering.\n5.';
    expect(preview(plan)).toBe('Compare the ordering.');
    expect(preview(`${plan} Write`)).toBe('Compare the ordering.');
  });

  it('does not end a sentence at the ordinal of an unpunctuated item', () => {
    expect(preview('Weighing it all. Steps:\n1. Check the refs\n2. Compare\n3. Read')).toBe(
      'Weighing it all.',
    );
    expect(preview('1. Check the refs\n2. Compare')).toBe('com_ui_thinking');
  });

  it('drops block markers and keeps the block above out of the sentence', () => {
    expect(preview('Options to weigh:\n- Use the cache.\n- Skip the read')).toBe('Use the cache.');
    expect(preview('Options:\n  * Use the cache.\n  + Reuse the index.')).toBe('Reuse the index.');
    expect(preview('Order:\n1) Fetch the refs.\n2) Sort')).toBe('Fetch the refs.');
    expect(preview('**Checking the refs**\n\nThe tags share a commit.')).toBe(
      'The tags share a commit.',
    );
    expect(preview('## Checking the refs\nThe tags share a commit.')).toBe(
      'The tags share a commit.',
    );
    expect(preview('Next up:\n## The tags share a commit.')).toBe('The tags share a commit.');
  });

  it('keeps a sentence whole across a soft line break', () => {
    expect(preview('I should compare the cached results\nwith the current response.')).toBe(
      'I should compare the cached results with the current response.',
    );
  });

  it('removes the marker of a resource', () => {
    expect(preview('The chart shows it. \\ui{a} Now')).toBe('The chart shows it.');
  });

  it('removes citation anchors in both forms, ending the sentence they follow', () => {
    expect(
      preview('The docs confirm it. \ue202turn0search2 - The notes say it shipped in 2.1. Now'),
    ).toBe('The notes say it shipped in 2.1.');
    expect(preview('The docs confirm it.\\ue202turn0search2 Then')).toBe('The docs confirm it.');
    expect(
      preview('It shipped.\ue202turn0search0\ue202turn1news3 \ue200\ue202turn0ref1\ue201 More'),
    ).toBe('It shipped.');
    expect(preview('\ue203Release 2.1 added it.\ue204\ue202turn0search1 Then')).toBe(
      'Release 2.1 added it.',
    );
  });

  it('keeps decimals, versions and CJK sentences whole', () => {
    expect(preview('The gain was 3.5 points on v2.1 today. Next up')).toBe(
      'The gain was 3.5 points on v2.1 today.',
    );
    expect(preview('先检查引用。然后比较')).toBe('先检查引用。');
  });
});

describe('the line of an artifact call', () => {
  const named = (key: TranslationKeys, values?: TOptions): string =>
    values ? `${key}:${String(values[0])}` : key;
  const text = (call: Record<string, unknown>) =>
    getLiveActivity([toPart(call, 'artifact')], named, []).text;

  it('names the artifact as soon as its title has arrived', () => {
    const call = { name: 'create_artifact', progress: 0.1 };
    expect(text({ ...call, args: '{"title":"Report","files":[{"pa' })).toBe(
      'com_ui_exhibit_creating:Report',
    );
    expect(text({ ...call, args: '' })).toBe('com_ui_exhibit_creating:com_ui_exhibit_untitled');
  });

  it('says what was published, and that a refusal is a failure', () => {
    const output = '{"artifact_id":"artifact_a","version":2,"kind":"html","title":"Report"}';
    expect(text({ name: 'update_artifact', output })).toBe('com_ui_exhibit_updated:Report');
    expect(
      text({ name: 'update_artifact', output: '{"saved":false,"error":{"code":"busy"}}' }),
    ).toBe('com_ui_failed_subject:com_ui_tool_name_update_artifact');
  });
});

describe('the line of a call the reviewer kept from running', () => {
  const named = (key: TranslationKeys, values?: TOptions): string =>
    values ? `${key}:${String(values[0])}` : key;
  const call = (decision: string, args = '{}') =>
    toPart(
      { name: 'lookup', args, output: 'no', runStepStatus: 'completed', approval: { decision } },
      'a',
    );

  it.each(['reject', 'respond'])('does not say that it ran after %s', (decision) => {
    expect(getLiveActivity([call(decision)], named, []).text).toBe('com_ui_not_run_subject:lookup');
    expect(getLiveActivity([call(decision, '{"intent":"Delete the file"}')], named, []).text).toBe(
      'com_ui_not_run_subject:Delete the file',
    );
  });

  it('says that an approved one ran', () => {
    expect(getLiveActivity([call('approve')], named, []).text).toBe(
      'com_ui_completed_function:lookup',
    );
  });
});

describe("the lines of a remote agent's step", () => {
  const named = (key: TranslationKeys, values?: TOptions): string =>
    values ? `${key}:${String(values[0])}` : key;
  const step = (call: Record<string, unknown>) =>
    toPart({ name: 'a2a_step', args: '{"tool":"look"}', runStepStatus: 'completed', ...call }, 'a');

  it('says that it ran only when its result came', () => {
    expect(getLiveActivity([step({ output: 'found' })], named, []).text).toBe(
      'com_ui_completed_function:look',
    );
    expect(getLiveActivity([step({})], named, []).text).toBe('look');
  });

  it('gives no remote words as the reason of a failure', () => {
    const output = 'Error: tool call failed: sign in first';
    expect(getFailedLines([step({ output })], localize, [])).toMatchObject([
      { text: 'Failed: look', detail: '' },
    ]);
  });
});
