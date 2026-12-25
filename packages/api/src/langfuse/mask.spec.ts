import type { AppConfig } from '@librechat/data-schemas';
import * as pattern from '~/protection/detectors/pattern';
import { getTraceMask } from './mask';

const KEY = 'sk-live-0123456789abcdefghij';
const custom = (id: string, regex: string, category?: 'custom' | 'email') => ({
  id,
  label: id,
  regex,
  ...(category == null ? {} : { category }),
});

function config(overrides: Partial<AppConfig> = {}): AppConfig {
  return { config: {}, ...overrides } as AppConfig;
}

/** A working inspector whose scan a test replaces. */
const inspector = () =>
  pattern.createPatternContentInspector({ starterPatterns: ['sk_prefix'] }, { linearTime: true });

function required(appConfig: AppConfig) {
  const mask = getTraceMask(appConfig);
  if (mask == null) {
    throw new Error('expected a trace mask');
  }
  return mask;
}

describe('getTraceMask', () => {
  it('has no mask without a deployment, a protected source, or an active pattern', () => {
    expect(getTraceMask(undefined)).toBeUndefined();
    expect(getTraceMask(config())).toBeUndefined();
    expect(
      getTraceMask(
        config({ filters: { messages: { pii: { action: 'audit', starterPatterns: [] } } } }),
      ),
    ).toBeUndefined();
    expect(getTraceMask(config({ config: { outputProtection: { version: 1 } } }))).toBeUndefined();
  });

  it('replaces each match with its category and leaves the rest readable', async () => {
    const mask = required(
      config({
        filters: {
          messages: {
            pii: { action: 'audit', customPatterns: [custom('employee', 'EMP-\\d{6}')] },
          },
        },
      }),
    );

    await expect(mask.text(`key ${KEY} for EMP-123456 in Lisbon`)).resolves.toBe(
      'key [CREDENTIAL] for [CUSTOM] in Lisbon',
    );
    await expect(mask.text('nothing to hide')).resolves.toBe('nothing to hide');
  });

  it('scans a trace with the patterns of every protected source at once', async () => {
    const mask = required(
      config({
        messageFilter: { pii: { starterPatterns: [], customPatterns: [custom('a', 'AAA-\\d+')] } },
        filters: {
          toolArguments: {
            pii: {
              action: 'redact',
              starterPatterns: [],
              customPatterns: [custom('b', 'BBB-\\d+', 'email')],
            },
          },
          files: { pii: { action: 'audit', starterPatterns: ['sk_prefix'] } },
        },
        config: {
          outputProtection: {
            version: 1,
            assistantText: {
              action: 'block',
              starterPatterns: [],
              customPatterns: [custom('c', 'CCC-\\d+')],
            },
            toolText: {
              action: 'block',
              starterPatterns: [],
              customPatterns: [custom('d', 'DDD-\\d+')],
            },
          },
        },
      } as Partial<AppConfig>),
    );

    await expect(mask.text(`AAA-1 BBB-2 CCC-3 DDD-4 ${KEY}`)).resolves.toBe(
      '[CUSTOM] [EMAIL] [CUSTOM] [CUSTOM] [CREDENTIAL]',
    );
  });

  it('merges overlapping matches into one replacement', async () => {
    const mask = required(
      config({
        filters: {
          messages: {
            pii: {
              action: 'audit',
              starterPatterns: [],
              customPatterns: [custom('long', 'ab\\d+'), custom('short', 'b\\d')],
            },
          },
          files: {
            pii: {
              action: 'audit',
              starterPatterns: [],
              customPatterns: [custom('tail', '\\d+z')],
            },
          },
        },
      }),
    );

    await expect(mask.text('x ab123z y')).resolves.toBe('x [CUSTOM] y');
  });

  it('compiles the built-in patterns once and a shared pattern set once', () => {
    const create = jest.spyOn(pattern, 'createPatternContentInspector');
    const shared = [custom('employee', 'EMP-\\d{6}')];
    required(
      config({
        langfuse: { protectedTraces: { maxCharacters: 9_001 } },
        filters: {
          messages: { pii: { action: 'audit', customPatterns: shared } },
          files: { pii: { action: 'audit', customPatterns: [...shared] } },
          toolArguments: { pii: { action: 'audit' } },
        },
      }),
    );

    expect(create).toHaveBeenCalledTimes(2);
    create.mockRestore();
  });

  it('keeps one mask for a policy however many config objects carry it', () => {
    const build = () =>
      config({
        langfuse: { protectedTraces: { maxCharacters: 9_002 } },
        filters: { messages: { pii: { action: 'audit' } } },
      });
    const first = build();

    expect(getTraceMask(first)).toBe(getTraceMask(first));
    expect(getTraceMask(build())).toBe(getTraceMask(first));
    expect(
      getTraceMask(
        config({
          langfuse: { protectedTraces: { maxCharacters: 9_003 } },
          filters: { messages: { pii: { action: 'audit' } } },
        }),
      ),
    ).not.toBe(getTraceMask(first));
  });

  it('has no mask when a pattern cannot be compiled or is incomplete', () => {
    expect(
      getTraceMask(
        config({
          filters: {
            messages: { pii: { action: 'audit', customPatterns: [custom('bad', '(unclosed')] } },
          },
        }),
      ),
    ).toBeUndefined();
    expect(
      getTraceMask(
        config({
          filters: { messages: { pii: { action: 'audit', customPatterns: [{ id: 'partial' }] } } },
        } as Partial<AppConfig>),
      ),
    ).toBeUndefined();
  });

  it('replaces a value longer than the limit without scanning it', async () => {
    const mask = required(
      config({
        langfuse: {
          protectedTraces: { maxCharacters: 64 },
          privacy: { redactionText: '[withheld]' },
        },
        filters: { messages: { pii: { action: 'audit' } } },
      }),
    );

    expect(mask.redaction).toBe('[withheld]');
    await expect(mask.text('a'.repeat(64))).resolves.toBe('a'.repeat(64));
    await expect(mask.text('a'.repeat(65))).resolves.toBe('[withheld]');
  });

  it('falls back to the defaults for limits outside the allowed range', async () => {
    const mask = required(
      config({
        langfuse: { protectedTraces: { maxCharacters: -1, maxSpanCharacters: 0.5 } },
        filters: { messages: { pii: { action: 'audit' } } },
      }),
    );

    await expect(mask.text('b'.repeat(65_536))).resolves.toBe('b'.repeat(65_536));
    await expect(mask.text('b'.repeat(65_537))).resolves.toBe('[CONTENT REDACTED]');
  });

  it('gives each span its own budget of text to scan', async () => {
    const mask = required(
      config({
        langfuse: { protectedTraces: { maxCharacters: 1_000, maxSpanCharacters: 1_500 } },
        filters: { messages: { pii: { action: 'audit' } } },
      }),
    );
    const span = mask.span();

    await expect(span(`${'c'.repeat(900)} ${KEY}`)).resolves.toBe(
      `${'c'.repeat(900)} [CREDENTIAL]`,
    );
    await expect(span('d'.repeat(900))).resolves.toBe('[CONTENT REDACTED]');
    await expect(span(`short ${KEY}`)).resolves.toBe('short [CREDENTIAL]');
    await expect(mask.span()('d'.repeat(900))).resolves.toBe('d'.repeat(900));
  });

  it('does not scan a long value twice or charge a known one to the budget', async () => {
    const locate = jest.fn((text: string) =>
      text.includes('EMP-1') ? [{ start: 0, end: 5, category: 'custom' as const }] : [],
    );
    const create = jest
      .spyOn(pattern, 'createPatternContentInspector')
      .mockReturnValue({ ...inspector(), locate });
    const mask = required(
      config({
        langfuse: { protectedTraces: { maxCharacters: 9_004, maxSpanCharacters: 700 } },
        filters: { messages: { pii: { action: 'audit' } } },
      }),
    );
    create.mockRestore();
    const long = `EMP-1 ${'e'.repeat(600)}`;
    const masked = `[CUSTOM] ${'e'.repeat(600)}`;

    await expect(mask.span()(long)).resolves.toBe(masked);
    const span = mask.span();
    await expect(span(long)).resolves.toBe(masked);
    await expect(span(long)).resolves.toBe(masked);
    expect(locate).toHaveBeenCalledTimes(1);
  });

  it('keeps a bounded number of matches, so match-heavy values are scanned again', async () => {
    const locate = jest.fn((text: string) =>
      Array.from({ length: text.length }, (_unused, start) => ({
        start,
        end: start + 1,
        category: 'custom' as const,
      })),
    );
    const create = jest
      .spyOn(pattern, 'createPatternContentInspector')
      .mockReturnValue({ ...inspector(), locate });
    const mask = required(
      config({
        langfuse: { protectedTraces: { maxCharacters: 4_001 } },
        filters: { messages: { pii: { action: 'audit' } } },
      }),
    );
    create.mockRestore();
    const value = (index: number) => String(index).padStart(4_000, 'm');

    await mask.text(value(0));
    await mask.text(value(0));
    expect(locate).toHaveBeenCalledTimes(1);

    // 4,000 matches a value: the 33rd puts the first one past the 131,072 kept.
    for (let index = 1; index <= 32; index++) {
      await mask.text(value(index));
    }
    await mask.text(value(32));
    expect(locate).toHaveBeenCalledTimes(33);
    await expect(mask.text(value(0))).resolves.toBe('[CUSTOM]'.repeat(4_000));
    expect(locate).toHaveBeenCalledTimes(34);
  });

  it('rejects when a detector fails, so the caller replaces the value', async () => {
    const create = jest.spyOn(pattern, 'createPatternContentInspector').mockReturnValue({
      ...inspector(),
      locate: () => {
        throw new Error('match limit');
      },
    });
    const mask = required(
      config({
        langfuse: { protectedTraces: { maxCharacters: 9_005 } },
        filters: { messages: { pii: { action: 'audit' } } },
      }),
    );
    create.mockRestore();

    await expect(mask.text('anything')).rejects.toThrow('match limit');
    await expect(mask.span()('anything')).rejects.toThrow('match limit');
  });

  it('gives other work a turn of the event loop while it scans', async () => {
    const mask = required(
      config({
        langfuse: { protectedTraces: { maxCharacters: 9_006, maxSpanCharacters: 1_000_000 } },
        filters: { messages: { pii: { action: 'audit' } } },
      }),
    );
    let turns = 0;
    let done = false;
    const tick = (): void => {
      if (done) {
        return;
      }
      turns += 1;
      setImmediate(tick);
    };
    setImmediate(tick);
    const spans = Array.from({ length: 4 }, () => mask.span());
    await Promise.all(
      spans.map(async (span, index) => {
        for (let value = 0; value < 16; value += 1) {
          await span(`${index}-${value} ${'f'.repeat(8_000)}`);
        }
      }),
    );
    done = true;

    // 4 spans x 16 values x 8 KB is 512 KB, a turn every 16 KB at most.
    expect(turns).toBeGreaterThanOrEqual(16);
  });
});
