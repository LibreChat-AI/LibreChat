import { createHash } from 'node:crypto';
import type { ExtractionResult } from '../extraction/client';
import { capabilities, fixture, reply } from '../extraction/fixture.helper';
import { createDocumentExtractor } from '../extraction/client';
import { createPdf } from './pdf.helper';
import { parseDocument } from './crud';

const limit = 64 * 1024;
const digest = (input: Buffer) => createHash('sha256').update(input).digest('hex');

/** The live processor and its PDF parser are exercised by scripts/extraction-container.mjs. */
describe('isolated PDF document extraction', () => {
  const documents = [27, 18, 5, 2].map((pages, index) => {
    const name = String(index);
    const bytes = createPdf(name, pages, index === 3 ? 20 : 0);
    const segments = Array.from({ length: pages }, (_, page) => ({
      kind: 'page' as const,
      index: page + 1,
      text: `Document ${name} page ${page + 1}`,
    }));
    return { name, bytes, segments };
  });
  const results = new Map<string, ExtractionResult>(
    documents.map(({ bytes, segments }) => {
      const inputSha256 = digest(bytes);
      return [
        inputSha256,
        {
          version: 1,
          operation: 'document.extract-text',
          format: 'pdf',
          inputSha256,
          textBytes: segments.reduce((sum, page) => sum + Buffer.byteLength(page.text), 0),
          segments,
        },
      ];
    }),
  );
  const blank = createPdf('blank', 1);
  let server: Awaited<ReturnType<typeof fixture>>;
  let extractor: ReturnType<typeof createDocumentExtractor>;

  beforeEach(async () => {
    server = await fixture((req, res) => {
      if (req.url === '/v1/capabilities') {
        req.resume();
        return reply(res, capabilities);
      }
      const hash = createHash('sha256');
      req.on('data', (chunk) => hash.update(chunk));
      req.on('end', () => {
        const id = hash.digest('hex');
        const result = results.get(id);
        if (result && req.url === '/v1/extract-text') return reply(res, result);
        reply(
          res,
          { error: { code: id === digest(blank) ? 'EMPTY_OUTPUT' : 'INVALID_DOCUMENT' } },
          422,
        );
      });
    });
    extractor = createDocumentExtractor({
      url: server.url,
      tokenFile: server.tokenFile,
      maxInputBytes: limit,
    });
  });
  afterEach(async () => server.close());

  const extract = (bytes: Buffer, name: string) =>
    parseDocument({
      file: {
        buffer: bytes,
        originalname: `${name}.pdf`,
        mimetype: 'application/pdf',
      } as Express.Multer.File,
      extractor,
    });

  function expected({ segments }: (typeof documents)[number]) {
    const text = segments.map((page) => page.text).join('\n');
    return { text, bytes: Buffer.byteLength(text) };
  }

  it('returns every page in order for serial uploads', async () => {
    for (const document of documents) {
      await expect(extract(document.bytes, document.name)).resolves.toMatchObject(
        expected(document),
      );
    }
  });

  it('keeps every concurrent upload bound to its own pages', async () => {
    const batch = Array.from({ length: 5 }, () => documents).flat();
    await expect(
      Promise.all(batch.map(({ bytes, name }) => extract(bytes, name))),
    ).resolves.toMatchObject(batch.map(expected));
  });

  it.each([
    ['blank', blank, 'EMPTY_OUTPUT'],
    ['invalid', Buffer.from('not a PDF'), 'INVALID_DOCUMENT'],
    ['oversized', Buffer.alloc(limit + 1), 'INPUT_LIMIT'],
  ])('rejects a %s PDF', async (kind, bytes, code) => {
    await expect(extract(bytes, kind)).rejects.toMatchObject({ code });
  });
});
