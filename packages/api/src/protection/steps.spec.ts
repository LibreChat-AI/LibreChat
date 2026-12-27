import { logger } from '@librechat/data-schemas';
import { FILTER_PII_READY_PATTERNS } from 'librechat-data-provider';
import type { FilterPiiAction, FiltersConfig } from 'librechat-data-provider';
import type { TextContentFragment } from './types';
import { inspectContent, inspectLargeContent } from './runtime';
import { extractFileContent } from './adapters/submissions';

const large = 'DE89 '.repeat(250_000);

function filters(action: FilterPiiAction): FiltersConfig {
  return { files: { pii: { action, starterPatterns: [...FILTER_PII_READY_PATTERNS] } } };
}

function fragments(extractedText: string): TextContentFragment[] {
  return [...extractFileContent({ extractedText })];
}

describe('inspectLargeContent', () => {
  let info: jest.SpyInstance;

  beforeEach(() => {
    info = jest.spyOn(logger, 'info').mockImplementation(() => logger);
  });

  it.each([
    ['nothing', large],
    ['a match at the end', `${large} ada@example.org`],
    ['two, of which the first pattern counts', `4111111111111111 ${large} ada@example.org`],
    ['a short text', 'ada@example.org'],
    ['no text', ''],
  ])('blocks and reports the same as inspectContent: %s', async (_name, text) => {
    for (const action of ['block', 'audit'] as const) {
      const config = { filters: filters(action) };
      const expected = inspectContent(fragments(text), config);
      const reports = info.mock.calls.splice(0);
      expect(await inspectLargeContent(fragments(text), config)).toEqual(expected);
      expect(info.mock.calls.splice(0)).toEqual(reports);
    }
  });

  it('lets other work run in between', async () => {
    let turns = 0;
    let done = false;
    const count = (): void => {
      turns++;
      if (!done) setImmediate(count);
    };
    setImmediate(count);
    await inspectLargeContent(fragments(large), { filters: filters('block') });
    done = true;
    expect(turns).toBeGreaterThan(3);
  });

  it('stops at the next pause when the signal is aborted', async () => {
    const controller = new AbortController();
    const reason = new Error('cancelled');
    setImmediate(() => controller.abort(reason));
    const text = `${large} ada@example.org`;
    await expect(
      inspectLargeContent(fragments(text), { filters: filters('audit') }, controller.signal),
    ).rejects.toBe(reason);
    const labels = info.mock.calls.map(([message]) => message);
    expect(labels.join()).not.toContain('iban');
  });

  it('does not start with an aborted signal', async () => {
    const reason = new Error('cancelled');
    await expect(
      inspectLargeContent(
        fragments('ada@example.org'),
        { filters: filters('block') },
        AbortSignal.abort(reason),
      ),
    ).rejects.toBe(reason);
  });

  it('answers without a policy', async () => {
    expect(await inspectLargeContent(fragments(large), {})).toBeNull();
  });
});
