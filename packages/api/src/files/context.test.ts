import { FileSources } from 'librechat-data-provider';
import type { IMongoFile } from '@librechat/data-schemas';
import type { ServerRequest } from '~/types';
import { extractFileContext, resolveFileTokenLimit } from './context';
import { countTokens as countModelTokens } from '~/utils/tokenizer';
import { buildMessageFiles } from '../utils/message';
import { noteSentFiles } from './encode/sent';

const makeReq = (fileTokenLimit: number | string = 1000) =>
  ({
    body: { fileTokenLimit },
    config: { fileConfig: {} },
  }) as ServerRequest;

const countTokens = (text: string) => text.length;

describe('extractFileContext', () => {
  it.each([0, '0', 1, 2, 1000])('saves only the notice sent at limit %s', async (limit) => {
    const pdfGaps = { total: 2, missing: 1, ranges: [[2, 2]] };
    const file = { file_id: 'a', filename: 'a.pdf', text: 'PDF', llmDeliveryPath: 'text', pdfGaps };
    const previous = {};
    const current = {};
    const args = { attachments: [file], tokenCountFn: countTokens };
    const [context] = await Promise.all([
      extractFileContext({ ...args, req: makeReq(limit), onSentFile: noteSentFiles(current) }),
      extractFileContext({ ...args, req: makeReq(), onSentFile: noteSentFiles(previous) }),
    ]);
    const [saved] = buildMessageFiles([file], [file], [previous, current]);
    expect(buildMessageFiles([file], [file], [previous])[0].pdfGaps).toEqual(pdfGaps);
    expect(saved.pdfGaps).toEqual(limit === 1000 ? pdfGaps : undefined);
    const note = '\n```\nLibreChat note for document 1: no readable text on page 2.';
    expect(context?.includes(note) ?? false).toBe(limit === 1000);
  });

  it('should skip files with llmDeliveryPath "none"', async () => {
    const file = {
      filename: 'hidden.txt',
      source: FileSources.text,
      text: 'do not include this',
      llmDeliveryPath: 'none',
    } as IMongoFile;

    await expect(
      extractFileContext({ attachments: [file], req: makeReq(), tokenCountFn: countTokens }),
    ).resolves.toBeUndefined();
  });

  it('should include legacy text-source files with undefined llmDeliveryPath', async () => {
    const file = {
      filename: 'legacy.txt',
      source: FileSources.text,
      text: 'legacy text',
    } as IMongoFile;

    const result = await extractFileContext({
      attachments: [file],
      req: makeReq(),
      tokenCountFn: countTokens,
    });

    expect(result).toContain('# "legacy.txt"');
    expect(result).toContain('legacy text');
  });

  it('should include standard-storage files with text and llmDeliveryPath "text"', async () => {
    const file = {
      filename: 'stored.txt',
      source: FileSources.local,
      text: 'stored extracted text',
      llmDeliveryPath: 'text',
    } as IMongoFile;

    const result = await extractFileContext({
      attachments: [file],
      req: makeReq(),
      tokenCountFn: countTokens,
    });

    expect(result).toContain('# "stored.txt"');
    expect(result).toContain('stored extracted text');
  });

  it('should skip HTML preview documents stored on generated files', async () => {
    const htmlPreview = {
      filename: 'table.csv',
      source: FileSources.local,
      text: '<!DOCTYPE html><html><head><title>Preview</title></head><body><table></table></body></html>',
      textFormat: 'html' as const,
      llmDeliveryPath: 'text',
    } as IMongoFile;
    const plainText = {
      filename: 'notes.txt',
      source: FileSources.local,
      text: 'actual file text',
      textFormat: 'text' as const,
      llmDeliveryPath: 'text',
    } as IMongoFile;

    const result = await extractFileContext({
      attachments: [htmlPreview, plainText],
      req: makeReq(),
      tokenCountFn: countTokens,
    });

    expect(result).toContain('actual file text');
    expect(result).not.toContain('Preview');
    expect(result).not.toContain('table.csv');
  });
});

describe('resolveFileTokenLimit', () => {
  it('uses the configured limit as the upper bound', () => {
    expect(resolveFileTokenLimit(500_000, 100_000)).toBe(100_000);
    expect(resolveFileTokenLimit('500000', 100_000)).toBe(100_000);
  });

  it('keeps a smaller requested limit', () => {
    expect(resolveFileTokenLimit(2_000, 100_000)).toBe(2_000);
    expect(resolveFileTokenLimit('2000', 100_000)).toBe(2_000);
    expect(resolveFileTokenLimit(0, 100_000)).toBe(0);
  });

  it('falls back to the configured limit without a usable requested value', () => {
    for (const requested of [undefined, '', 'many', -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(resolveFileTokenLimit(requested, 100_000)).toBe(100_000);
    }
  });

  it('keeps a configured limit of zero', () => {
    expect(resolveFileTokenLimit(5_000, 0)).toBe(0);
  });
});

describe('extractFileContext limits', () => {
  const file = {
    filename: 'long.txt',
    source: FileSources.text,
    text: 'a'.repeat(200),
    llmDeliveryPath: 'text',
  } as IMongoFile;
  const run = (fileTokenLimit: number) =>
    extractFileContext({
      attachments: [file],
      req: {
        body: { fileTokenLimit },
        config: { fileConfig: { fileTokenLimit: 50 } },
      } as ServerRequest,
      tokenCountFn: countTokens,
    });

  /** Truncation stops a little under the limit, so this reads how much of the file was kept. */
  const kept = async (fileTokenLimit: number) =>
    Math.max(...((await run(fileTokenLimit))?.match(/a{2,}/g) ?? ['']).map((run) => run.length));

  it('does not let a request raise the configured limit', async () => {
    const length = await kept(1_000);
    expect(length).toBeGreaterThan(20);
    expect(length).toBeLessThanOrEqual(50);
  });

  it('lets a request lower the configured limit', async () => {
    const length = await kept(20);
    expect(length).toBeGreaterThan(0);
    expect(length).toBeLessThanOrEqual(20);
  });
});

describe('extractFileContext for a file over the limit', () => {
  const LIMIT = 300;
  const words = (length: number) => 'word '.repeat(Math.ceil(length / 5)).slice(0, length);
  const note = (filename: string) =>
    `[The file "${filename}" continues. Only the first part is included here because of its length.]`;
  const run = (
    files: Record<string, string>,
    fileTokenLimit = LIMIT,
    tokenCountFn: Parameters<typeof extractFileContext>[0]['tokenCountFn'] = countTokens,
  ) =>
    extractFileContext({
      attachments: Object.entries(files).map(([filename, text]) => ({
        filename,
        text,
        llmDeliveryPath: 'text',
      })),
      req: { body: { fileTokenLimit } },
      tokenCountFn,
    });

  it('says after the block of file text that the file continues', async () => {
    const result = await run({ 'long.txt': words(1000) });
    const [, kept] =
      result?.match(/^Attached document\(s\):\n```md# "long\.txt"\n([^]*)\n\n```\n(?=\[)/) ?? [];

    expect(result?.endsWith(`\n\`\`\`\n${note('long.txt')}`)).toBe(true);
    expect(kept).toMatch(/^(?:word )+word$/);
    expect(kept.length + note('long.txt').length).toBeLessThanOrEqual(LIMIT);
  });

  it('leaves files up to exactly the limit as they are', async () => {
    const text = words(LIMIT);
    expect(await run({ 'fits.txt': text })).toBe(
      `Attached document(s):\n\`\`\`md# "fits.txt"\n${text}\n\n\`\`\``,
    );
    expect(await run({ 'over.txt': `${text}s` })).toContain(note('over.txt'));
  });

  it('marks only the files that were cut and keeps the others in their own blocks', async () => {
    const result = await run({
      'a.txt': 'first',
      'b.txt': words(1000),
      'c.txt': 'third',
      'd.txt': words(1000),
    });
    const outline = result?.replace(/(?:word )+word/g, '<text>');

    expect(outline).toBe(
      [
        'Attached document(s):',
        '```md# "a.txt"',
        'first',
        '',
        '',
        '---',
        '',
        '# "b.txt"',
        '<text>',
        '',
        '```',
        note('b.txt'),
        '',
        '```md',
        '# "c.txt"',
        'third',
        '',
        '',
        '---',
        '',
        '# "d.txt"',
        '<text>',
        '',
        '```',
        note('d.txt'),
      ].join('\n'),
    );
  });

  it('keeps the page notice of a PDF apart from the note of a file that was cut', async () => {
    const pdfGaps = { total: 2, missing: 1, ranges: [[2, 2]] };
    const cut = { filename: 'long.txt', text: words(1000), llmDeliveryPath: 'text' };
    const pdf = { filename: 'a.pdf', text: 'PDF', llmDeliveryPath: 'text', pdfGaps };
    const send = (attachments: Parameters<typeof extractFileContext>[0]['attachments']) =>
      extractFileContext({
        attachments,
        req: { body: { fileTokenLimit: LIMIT } },
        tokenCountFn: countTokens,
      });
    const notice = (position: number) =>
      `LibreChat note for document ${position}: no readable text on page 2.`;

    expect(await send([cut, pdf])).toMatch(
      new RegExp(`\\n\\n\`\`\`md\\n# "a\\.pdf"\\nPDF\\n\\n\`\`\`\\n${notice(2)}$`),
    );
    expect((await send([pdf, cut]))?.endsWith(`${note('long.txt')}\n${notice(1)}`)).toBe(true);
  });

  it('leaves out the note when the limit cannot hold it', async () => {
    const limit = note('long.txt').length;
    const cut = await run({ 'long.txt': words(1000) }, limit);

    expect(cut).not.toContain('continues');
    expect(cut?.endsWith('word\n\n```')).toBe(true);
    expect(await run({ 'long.txt': words(1000) }, limit + 40)).toContain(note('long.txt'));
  });

  it('stays within the limit and the same on every turn with the real token counter', async () => {
    const files = {
      'report "final" 😀.txt': 'Ünïcode words, 漢字 and 😀 in one line.\n'.repeat(400),
    };
    const first = await run(files, 500, countModelTokens);
    const [, kept, line] = first?.match(/😀\.txt"\n([^]*)\n\n```\n(\[.*\])$/) ?? [];

    expect(line).toBe(
      '[The file "report \\"final\\" 😀.txt" continues. Only the first part is included here because of its length.]',
    );
    expect(await countModelTokens(`${kept}\n${line}`)).toBeLessThanOrEqual(500);
    expect(await countModelTokens(kept)).toBeGreaterThan(400);
    expect(await run(files, 500, countModelTokens)).toBe(first);
  });
});
