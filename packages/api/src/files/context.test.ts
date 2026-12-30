import { FileSources } from 'librechat-data-provider';
import type { IMongoFile } from '@librechat/data-schemas';
import type { ServerRequest } from '~/types';
import { extractFileContext, resolveFileTokenLimit } from './context';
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
