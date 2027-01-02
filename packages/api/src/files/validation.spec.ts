import { logger } from '@librechat/data-schemas';
import { Providers, StandardGraph } from '@librechat/agents';
import { HumanMessage } from '@librechat/agents/langchain/messages';
import { mbToBytes, pdfPageCountSchema } from 'librechat-data-provider';
import type { ServerRequest } from '~/types';
import {
  validatePdf,
  readPdfPages,
  countPdfPages,
  validateVideo,
  validateAudio,
  validateBedrockDocument,
  getBedrockDocumentLimit,
  getAnthropicPdfPageLimit,
} from './validation';
import { countFormattedMessageTokens, createCachedTokenCounter } from '~/agents/client';
import { encodeAndFormatDocuments } from './encode/document';
import * as parser from './pdf-process';

/** Builds a valid PDF with `pages` real pages and optional incremental-update page rewrites. */
function createValidPdf(pages: number, incrementalRewrites = 0, tag = ''): Buffer {
  const objects = ['', '<< /Type /Catalog /Pages 2 0 R >>', ''];
  const kids: string[] = [];
  for (let page = 1; page <= pages; page++) {
    const index = objects.length;
    kids.push(`${index} 0 R`);
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>');
  }
  objects[2] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages} >>`;
  let pdf = `%PDF-1.7\n${tag ? `% ${tag}\n` : ''}`;
  const offsets = [0];
  for (let i = 1; i < objects.length; i++) {
    offsets.push(pdf.length);
    pdf += `${i} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const startXref = pdf.length;
  pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  pdf += offsets
    .slice(1)
    .map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`)
    .join('');
  pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${startXref}\n%%EOF\n`;

  if (incrementalRewrites > 0) {
    const updates: Array<[number, number]> = [];
    for (let i = 0; i < incrementalRewrites; i++) {
      const objNum = 3 + i;
      updates.push([objNum, pdf.length]);
      pdf += `${objNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Rotate 0 >>\nendobj\n`;
    }
    const incXref = pdf.length;
    pdf += `xref\n3 ${incrementalRewrites}\n`;
    pdf += updates.map(([, offset]) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
    pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R /Prev ${startXref} >>\nstartxref\n${incXref}\n%%EOF\n`;
  }

  return Buffer.from(pdf, 'ascii');
}

describe('PDF Validation with fileConfig.endpoints.*.fileSizeLimit', () => {
  /** Helper to create a PDF buffer with valid header */
  const createMockPdfBuffer = (sizeInMB: number): Buffer => {
    const bytes = Math.floor(sizeInMB * 1024 * 1024);
    const buffer = Buffer.alloc(bytes);
    buffer.write('%PDF-1.4\n', 0);
    return buffer;
  };

  describe('validatePdf - OpenAI provider', () => {
    const provider = Providers.OPENAI;

    it('should accept PDF within provider limit when no config provided', async () => {
      const pdfBuffer = createMockPdfBuffer(8);
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider);

      expect(result.isValid).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it('should reject PDF exceeding provider limit when no config provided', async () => {
      const pdfBuffer = createMockPdfBuffer(52);
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider);

      expect(result.isValid).toBe(false);
      expect(result.error).toContain('52MB');
      expect(result.error).toContain('50MB');
    });

    it('should use configured limit when it is lower than provider limit', async () => {
      const configuredLimit = 5 * 1024 * 1024; // 5MB
      const pdfBuffer = createMockPdfBuffer(7); // Between configured and provider limit
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider, configuredLimit);

      expect(result.isValid).toBe(false);
      expect(result.error).toContain('7MB');
      expect(result.error).toContain('5MB');
    });

    it('should allow configured limit higher than provider default', async () => {
      const configuredLimit = 100 * 1024 * 1024; // 100MB (higher than 50MB provider default)
      const pdfBuffer = createMockPdfBuffer(60); // Between provider default and configured limit
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider, configuredLimit);

      expect(result.isValid).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it('should accept PDF within both configured and provider limits', async () => {
      const configuredLimit = 50 * 1024 * 1024; // 50MB
      const pdfBuffer = createMockPdfBuffer(8);
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider, configuredLimit);

      expect(result.isValid).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it('should accept PDF within lower configured limit', async () => {
      const configuredLimit = 5 * 1024 * 1024; // 5MB
      const pdfBuffer = createMockPdfBuffer(4);
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider, configuredLimit);

      expect(result.isValid).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it('should handle exact limit size correctly', async () => {
      const configuredLimit = 10 * 1024 * 1024; // Exactly 10MB
      const pdfBuffer = Buffer.alloc(10 * 1024 * 1024);
      pdfBuffer.write('%PDF-1.4\n', 0);
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider, configuredLimit);

      expect(result.isValid).toBe(true);
    });

    it('flags >150-page PDFs on direct OpenAI without rejecting them, and stays silent at 150, on count failure, and on other providers', async () => {
      const pdf151 = createValidPdf(151, 0, 'openai-151');
      const pdf150 = createValidPdf(150, 0, 'openai-150');
      const damaged = Buffer.from('%PDF-1.7\nopenai damaged pdf structure\n', 'latin1');

      const over = await validatePdf(pdf151, pdf151.length, provider);
      expect(over).toEqual({ isValid: true, imagePageLimitExceeded: true });

      const atLimit = await validatePdf(pdf150, pdf150.length, provider);
      expect(atLimit).toEqual({ isValid: true });

      const failed = await validatePdf(damaged, damaged.length, provider);
      expect(failed).toEqual({ isValid: true });

      const customGateway = await validatePdf(
        pdf151,
        pdf151.length,
        provider,
        undefined,
        undefined,
        undefined,
        { endpoint: 'CustomOpenAI' },
      );
      expect(customGateway).toEqual({ isValid: true });

      const azure = await validatePdf(pdf151, pdf151.length, Providers.AZURE);
      expect(azure).toEqual({ isValid: true });

      const xai = await validatePdf(pdf151, pdf151.length, Providers.XAI);
      expect(xai).toEqual({ isValid: true });

      // Web chat request keeps its size-based token budget unchanged (no pdfPages symbol stamped).
      const file = {
        filename: 'long.pdf',
        filepath: 'long.pdf',
        file_id: 'long-151',
        source: 'local',
        type: 'application/pdf',
        bytes: pdf151.length,
      };
      const { documents } = await encodeAndFormatDocuments(
        {},
        [file],
        {
          provider,
          useResponsesApi: true,
          inlineContent: new Map([[file, pdf151.toString('base64')]]),
        },
        jest.fn(),
      );
      expect(countFormattedMessageTokens({ content: documents }, 'o200k_base')).toBeLessThan(
        10_000,
      );
    });
  });

  it.each([
    [Providers.OPENAI, true],
    [Providers.OPENAI, false],
    [Providers.GOOGLE, false],
  ] as const)(
    'uses the validated PDF pages for %s (Responses: %s)',
    async (provider, useResponsesApi) => {
      const pdf = createValidPdf(3);
      const file = {
        filename: 'report.pdf',
        filepath: 'report.pdf',
        file_id: 'report',
        source: 'local',
        type: 'application/pdf',
        bytes: pdf.length,
      };
      const { documents } = await encodeAndFormatDocuments(
        {},
        [file],
        {
          provider,
          useResponsesApi,
          requireAll: true,
          inlineContent: new Map([[file, pdf.toString('base64')]]),
        },
        jest.fn(),
      );
      const counter = await createCachedTokenCounter('o200k_base');
      const formatted = countFormattedMessageTokens({ content: documents }, 'o200k_base');
      const empty = countFormattedMessageTokens({ content: [] }, 'o200k_base');
      expect(formatted - empty).toBe(4725);
      const message = new HumanMessage({ content: documents.map((block) => ({ ...block })) });
      expect(counter(message)).toBe(formatted);
    },
  );

  describe('validatePdf - Anthropic provider', () => {
    const provider = Providers.ANTHROPIC;

    it.each([false, true])(
      'budgets a large one-page PDF by page count (shared: %s)',
      async (shared) => {
        const pdf = createValidPdf(1, 0, 'x'.repeat(1_000_000));
        const file = {
          filename: 'scan.pdf',
          filepath: 'scan.pdf',
          file_id: 'scan',
          source: 'local',
          type: 'application/pdf',
          bytes: pdf.length,
        };
        const { documents } = await encodeAndFormatDocuments(
          {} as ServerRequest,
          [file],
          {
            provider,
            recipients: shared ? [{ provider: Providers.GOOGLE }] : [],
            inlineContent: new Map([[file, pdf.toString('base64')]]),
          },
          jest.fn(),
        );
        const counter = await createCachedTokenCounter('claude');
        const message = new HumanMessage({ content: documents.map((block) => ({ ...block })) });
        const tokens = countFormattedMessageTokens({ role: 'user', content: documents }, 'claude');
        const empty = countFormattedMessageTokens({ role: 'user', content: [] }, 'claude');
        expect(tokens - empty).toBe(2310);
        expect(counter(message) - counter(new HumanMessage({ content: [] }))).toBe(2310);

        const graph = new StandardGraph({
          runId: 'pdf-budget',
          agents: [
            { agentId: 'primary', provider, maxContextTokens: 8000, summarizationEnabled: false },
          ],
          tokenCounter: counter,
          indexTokenCountMap: { 0: tokens },
        });
        graph.overrideTestModel(['Read the scan.']);
        await graph
          .createAgentNode('primary')
          .invoke(
            { messages: [message] },
            { configurable: { thread_id: graph.runId }, recursionLimit: 12 },
          );
      },
    );

    it('should accept PDF within provider limit when no config provided', async () => {
      const pdfBuffer = createMockPdfBuffer(20);
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider);

      expect(result.isValid).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it('should reject PDF exceeding provider limit when no config provided', async () => {
      const pdfBuffer = createMockPdfBuffer(98);
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider);

      expect(result.isValid).toBe(false);
      expect(result.error).toContain('98MB');
      expect(result.error).toContain('96MB');
    });

    it('should use configured limit when it is lower than provider limit', async () => {
      const configuredLimit = mbToBytes(15); // 15MB
      const pdfBuffer = createMockPdfBuffer(20); // Between configured and provider limit
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider, configuredLimit);

      expect(result.isValid).toBe(false);
      expect(result.error).toContain('20MB');
      expect(result.error).toContain('15MB');
    });

    it('should allow configured limit higher than provider default', async () => {
      const configuredLimit = mbToBytes(200); // 200MB (higher than 96MB provider default)
      const pdfBuffer = createMockPdfBuffer(100); // Between provider default and configured limit
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider, configuredLimit);

      expect(result.isValid).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it('should reject encrypted PDFs regardless of size', async () => {
      const pdfBuffer = Buffer.alloc(1024);
      pdfBuffer.write('%PDF-1.4\n', 0);
      pdfBuffer.write('/Encrypt ', 100);
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider);

      expect(result.isValid).toBe(false);
      expect(result.error).toContain('encrypted');
    });

    it('should reject PDFs with invalid header', async () => {
      const pdfBuffer = Buffer.alloc(1024);
      pdfBuffer.write('INVALID', 0);
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider);

      expect(result.isValid).toBe(false);
      expect(result.error).toContain('PDF header');
    });

    it('should reject PDFs that are too small', async () => {
      const pdfBuffer = Buffer.alloc(3);
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider);

      expect(result.isValid).toBe(false);
      expect(result.error).toContain('too small');
    });
  });

  describe('validatePdf - Anthropic page limit', () => {
    const provider = Providers.ANTHROPIC;

    it('should use the parsed page count, not raw /Type /Page matches', async () => {
      // An incremental update leaves 20 superseded page objects in the file (106 raw matches for 86 real pages).
      const resaved = createValidPdf(86, 20, 'resaved-86');
      expect(resaved.toString('binary').match(/\/Type[\s]*\/Page[^s]/g)).toHaveLength(106);
      const spy = jest.spyOn(parser, 'parsePdfInProcess');

      const result = await validatePdf(resaved, resaved.length, provider);

      expect(result.isValid).toBe(true);
      expect(spy).toHaveBeenCalledWith(resaved, pdfPageCountSchema.parse({}));
    });

    it('should reject more than 100 pages on a 200k-context model', async () => {
      const pdf101 = createValidPdf(101, 0, 'reject-200k');
      const result = await validatePdf(
        pdf101,
        pdf101.length,
        provider,
        undefined,
        'claude-haiku-4-5',
      );

      expect(result.isValid).toBe(false);
      expect(result.error).toBe("PDF has 101 pages, exceeding Anthropic's 100-page limit");
    });

    it('should apply the 100-page limit when the model is unknown', async () => {
      const pdf101 = createValidPdf(101, 0, 'unknown-model');
      const result = await validatePdf(pdf101, pdf101.length, provider);

      expect(result.isValid).toBe(false);
      expect(result.error).toContain('100-page limit');
    });

    it('should accept up to 600 pages on a 1M-context model', async () => {
      const pdf600 = createValidPdf(600, 0, 'accept-1m');
      const result = await validatePdf(
        pdf600,
        pdf600.length,
        provider,
        undefined,
        'claude-opus-5-5',
      );

      expect(result.isValid).toBe(true);
    });

    it('should accept up to 600 pages on a Vertex-formatted 1M-context model ID', async () => {
      expect(getAnthropicPdfPageLimit('claude-opus-5-5@20260901')).toBe(600);
      const pdf600 = createValidPdf(600, 0, 'accept-vertex-1m');
      const result = await validatePdf(
        pdf600,
        pdf600.length,
        provider,
        undefined,
        'claude-opus-5-5@20260901',
      );

      expect(result.isValid).toBe(true);
    });

    it('should reject more than 600 pages on a 1M-context model', async () => {
      const pdf601 = createValidPdf(601, 0, 'reject-1m');
      const result = await validatePdf(
        pdf601,
        pdf601.length,
        provider,
        undefined,
        'claude-opus-5-5',
      );

      expect(result.isValid).toBe(false);
      expect(result.error).toBe("PDF has 601 pages, exceeding Anthropic's 600-page limit");
    });

    it('should parse each PDF only once across repeated validations and model switches', async () => {
      const pdf150 = createValidPdf(150, 0, 'cached-150');
      const spy = jest.spyOn(parser, 'parsePdfInProcess');

      const allowed = await validatePdf(
        pdf150,
        pdf150.length,
        provider,
        undefined,
        'claude-opus-5-5',
      );
      const rejected = await validatePdf(
        pdf150,
        pdf150.length,
        provider,
        undefined,
        'claude-haiku-4-5',
      );

      expect(allowed.isValid).toBe(true);
      expect(rejected.isValid).toBe(false);
      expect(rejected.error).toBe("PDF has 150 pages, exceeding Anthropic's 100-page limit");
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('uses the deployment limits and scopes cached results to those limits', async () => {
      const pdf = createValidPdf(2, 0, 'configured-limits');
      const spy = jest.spyOn(parser, 'parsePdfInProcess');
      const limits = { timeoutMs: 5_000, maxMemoryMiB: 300 };

      await validatePdf(pdf, pdf.length, provider, undefined, undefined, limits);
      await validatePdf(pdf, pdf.length, provider, undefined, undefined, limits);
      await validatePdf(pdf, pdf.length, provider);

      expect(spy).toHaveBeenNthCalledWith(1, pdf, limits);
      expect(spy).toHaveBeenNthCalledWith(2, pdf, pdfPageCountSchema.parse({}));
      expect(spy).toHaveBeenCalledTimes(2);
    });

    it('should deduplicate concurrent page counts for the same PDF bytes', async () => {
      const pdf150 = createValidPdf(150, 0, 'concurrent-150');
      const parse = parser.parsePdfInProcess;
      let signalStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        signalStarted = resolve;
      });
      let releaseGate!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      const spy = jest
        .spyOn(parser, 'parsePdfInProcess')
        .mockImplementation(async (input, limits) => {
          signalStarted();
          await gate;
          return parse(input, limits);
        });

      const first = validatePdf(pdf150, pdf150.length, provider, undefined, 'claude-opus-5-5');
      await started;
      const second = validatePdf(pdf150, pdf150.length, provider, undefined, 'claude-haiku-4-5');

      releaseGate();
      const [allowed, rejected] = await Promise.all([first, second]);

      expect(allowed.isValid).toBe(true);
      expect(rejected.isValid).toBe(false);
      expect(rejected.error).toBe("PDF has 150 pages, exceeding Anthropic's 100-page limit");
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('terminates a parser that runs past the deadline and frees the slot for the next file', async () => {
      const input = createValidPdf(2, 0, 'parser-deadline');

      const limits = pdfPageCountSchema.parse({});
      await expect(
        parser.parsePdfInProcess(input, { ...limits, timeoutMs: 1 }),
      ).rejects.toMatchObject({ name: 'DocumentServiceError', code: 'BUSY' });
      await expect(parser.parsePdfInProcess(input, limits)).resolves.toBe(2);
    });

    it('counts again after a count ran out of time', async () => {
      const pdf = createValidPdf(2, 0, 'counted-again');
      const parse = parser.parsePdfInProcess;
      const spy = jest
        .spyOn(parser, 'parsePdfInProcess')
        .mockImplementationOnce((input, limits) => parse(input, { ...limits, timeoutMs: 1 }));

      await expect(countPdfPages(pdf)).resolves.toBeNull();
      /** A turn checks the same file for each of its agents, and the next turn loads it anew. */
      await expect(validatePdf(pdf, pdf.length, Providers.ANTHROPIC)).resolves.toEqual({
        isValid: true,
      });
      await expect(validatePdf(pdf, pdf.length, Providers.OPENAI)).resolves.toEqual({
        isValid: true,
      });
      expect(spy).toHaveBeenCalledTimes(1);
      await expect(countPdfPages(Buffer.from(pdf))).resolves.toBe(2);
      await expect(countPdfPages(pdf)).resolves.toBe(2);
      expect(spy).toHaveBeenCalledTimes(2);
    });

    it('counts again after the process for it did not start', async () => {
      const pdf = createValidPdf(3, 0, 'not-started');
      const path = jest.replaceProperty(process, 'execPath', '/no/such/program');
      await expect(readPdfPages(pdf)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
      path.restore();
      await expect(readPdfPages(Buffer.from(pdf))).resolves.toBe(3);
    });

    it('reads a PDF that cannot be parsed only once', async () => {
      const malformed = Buffer.from('%PDF-1.7\nread only once\n', 'latin1');
      const spy = jest.spyOn(parser, 'parsePdfInProcess');

      await expect(countPdfPages(malformed)).resolves.toBeNull();
      await expect(countPdfPages(malformed)).resolves.toBeNull();
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('should leave the page limit to the provider when the PDF cannot be parsed', async () => {
      const malformed = Buffer.from('%PDF-1.7\nnot a valid pdf structure\n', 'latin1');
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);

      const result = await validatePdf(malformed, malformed.length, provider);

      expect(result.isValid).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        'Could not count PDF pages, leaving the page limit to the provider',
      );
      warn.mockRestore();
    });
  });

  describe('validatePdf - Bedrock provider', () => {
    const provider = Providers.BEDROCK;

    it('should accept PDF within provider limit when no config provided', async () => {
      const pdfBuffer = createMockPdfBuffer(3);
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider);

      expect(result.isValid).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it('should reject PDF exceeding 4.5MB hard limit when no config provided', async () => {
      const pdfBuffer = createMockPdfBuffer(5);
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider);

      expect(result.isValid).toBe(false);
      expect(result.error).toContain('4.5MB');
    });

    it('should use configured limit when it is lower than provider limit', async () => {
      const configuredLimit = mbToBytes(2);
      const pdfBuffer = createMockPdfBuffer(3);
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider, configuredLimit);

      expect(result.isValid).toBe(false);
      expect(result.error).toContain('2.0MB');
    });

    it('should allow configured limit higher than 4.5MB default', async () => {
      const configuredLimit = mbToBytes(512);
      const pdfBuffer = createMockPdfBuffer(5);
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider, configuredLimit);

      expect(result.isValid).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it('should reject PDFs with invalid header', async () => {
      const pdfBuffer = Buffer.alloc(1024);
      pdfBuffer.write('INVALID', 0);
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider);

      expect(result.isValid).toBe(false);
      expect(result.error).toContain('PDF header');
    });

    it('should reject PDFs that are too small', async () => {
      const pdfBuffer = Buffer.alloc(3);
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider);

      expect(result.isValid).toBe(false);
      expect(result.error).toContain('too small');
    });
  });

  describe('validatePdf - Bedrock with model-specific exemptions', () => {
    const provider = Providers.BEDROCK;

    it('should exempt Claude 4+ PDFs from the 4.5MB limit', async () => {
      const pdfBuffer = createMockPdfBuffer(10);
      const model = 'anthropic.claude-sonnet-4-20250514-v1:0';
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider, undefined, model);

      expect(result.isValid).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it('should exempt Claude 4+ PDFs via cross-region inference profile ID', async () => {
      const pdfBuffer = createMockPdfBuffer(10);
      const model = 'us.anthropic.claude-sonnet-4-20250514-v1:0';
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider, undefined, model);

      expect(result.isValid).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it('should exempt Nova PDFs from the 4.5MB limit', async () => {
      const pdfBuffer = createMockPdfBuffer(10);
      const model = 'amazon.nova-pro-v1:0';
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider, undefined, model);

      expect(result.isValid).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it('should exempt Nova PDFs via cross-region inference profile ID', async () => {
      const pdfBuffer = createMockPdfBuffer(10);
      const model = 'us.amazon.nova-pro-v1:0';
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider, undefined, model);

      expect(result.isValid).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it.each([
      'anthropic.claude-opus-5',
      'global.anthropic.claude-opus-5',
      'us.anthropic.claude-opus-5',
      'global.anthropic.claude-sonnet-5',
      'global.anthropic.claude-fable-5',
    ])('should exempt undated Claude 4+ ID %s from the 4.5MB limit', async (model) => {
      /** These IDs end at the major version, so a pattern requiring a trailing
       * `-` after it silently dropped the exemption. */
      const pdfBuffer = createMockPdfBuffer(10);
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider, undefined, model);

      expect(result.isValid).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it.each([
      'global.anthropic.claude-opus-4-8',
      'global.anthropic.claude-opus-4-7',
      'global.anthropic.claude-sonnet-4-6',
      'global.anthropic.claude-opus-4-6-v1',
    ])('should exempt global inference profile ID %s', async (model) => {
      const pdfBuffer = createMockPdfBuffer(10);
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider, undefined, model);

      expect(result.isValid).toBe(true);
    });

    it.each(['claude-opus-5', 'claude-sonnet-5', 'claude-opus-4-8', 'claude-fable-5'])(
      'should exempt bare application inference profile ID %s',
      async (model) => {
        /** A LibreChat model ID mapping to an application inference profile has
         * no `anthropic.` segment. */
        const pdfBuffer = createMockPdfBuffer(10);
        const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider, undefined, model);

        expect(result.isValid).toBe(true);
        expect(result.error).toBeUndefined();
      },
    );

    it.each(['claude-4-6-opus', 'claude-5-sonnet', 'anthropic.claude-4-6-opus'])(
      'should exempt version-first ID %s',
      async (model) => {
        const pdfBuffer = createMockPdfBuffer(10);
        const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider, undefined, model);

        expect(result.isValid).toBe(true);
      },
    );

    it.each([
      'anthropic.claude-3-5-sonnet-20241022-v2:0',
      'anthropic.claude-3-opus-20240229-v1:0',
      'claude-3-5-sonnet',
      'claude-3-opus',
      'mistral.mistral-large-2402-v1:0',
    ])('should NOT exempt pre-Claude-4 or non-Claude model %s', async (model) => {
      /** The relaxed prefix must not pull in Claude 3.x or other providers. */
      const pdfBuffer = createMockPdfBuffer(10);
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider, undefined, model);

      expect(result.isValid).toBe(false);
      expect(result.error).toContain('4.5MB');
    });

    it('should still enforce 4.5MB for non-exempt models without config override', async () => {
      const pdfBuffer = createMockPdfBuffer(5);
      const model = 'anthropic.claude-3-5-sonnet-20241022-v2:0';
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider, undefined, model);

      expect(result.isValid).toBe(false);
      expect(result.error).toContain('4.5MB');
    });

    it('should accept PDFs below 32MB for exempt Claude 4+ models', async () => {
      const pdfBuffer = createMockPdfBuffer(30);
      const model = 'anthropic.claude-opus-4-20250514-v1:0';
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider, undefined, model);

      expect(result.isValid).toBe(true);
    });

    it('should reject exempt model PDFs exceeding 32MB', async () => {
      const pdfBuffer = createMockPdfBuffer(35);
      const model = 'anthropic.claude-sonnet-4-20250514-v1:0';
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider, undefined, model);

      expect(result.isValid).toBe(false);
      expect(result.error).toContain('32.0MB');
    });

    it('should respect configuredFileSizeLimit when lower than 32MB for exempt models', async () => {
      const configuredLimit = mbToBytes(10);
      const pdfBuffer = createMockPdfBuffer(15);
      const model = 'anthropic.claude-sonnet-4-20250514-v1:0';
      const result = await validatePdf(
        pdfBuffer,
        pdfBuffer.length,
        provider,
        configuredLimit,
        model,
      );

      expect(result.isValid).toBe(false);
      expect(result.error).toContain('10.0MB');
    });

    it('should allow configuredFileSizeLimit higher than 32MB for exempt models', async () => {
      const configuredLimit = mbToBytes(50);
      const pdfBuffer = createMockPdfBuffer(35);
      const model = 'amazon.nova-pro-v1:0';
      const result = await validatePdf(
        pdfBuffer,
        pdfBuffer.length,
        provider,
        configuredLimit,
        model,
      );

      expect(result.isValid).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it('should allow configuredFileSizeLimit higher than 4.5MB for non-exempt models', async () => {
      const configuredLimit = mbToBytes(100);
      const pdfBuffer = createMockPdfBuffer(5);
      const model = 'anthropic.claude-3-5-sonnet-20241022-v2:0';
      const result = await validatePdf(
        pdfBuffer,
        pdfBuffer.length,
        provider,
        configuredLimit,
        model,
      );

      expect(result.isValid).toBe(true);
      expect(result.error).toBeUndefined();
    });
  });

  describe('getBedrockDocumentLimit', () => {
    const claude4 = 'anthropic.claude-sonnet-4-20250514-v1:0';

    it('is 4.5MB by default and 32MB for a type the model exempts', () => {
      expect(getBedrockDocumentLimit('text/csv')).toBe(mbToBytes(4.5));
      expect(getBedrockDocumentLimit('application/pdf', undefined, claude4)).toBe(mbToBytes(32));
      expect(getBedrockDocumentLimit('text/csv', undefined, claude4)).toBe(mbToBytes(4.5));
    });

    it('gives way to a limit the operator set, lower or higher', () => {
      expect(getBedrockDocumentLimit('text/csv', mbToBytes(2))).toBe(mbToBytes(2));
      expect(getBedrockDocumentLimit('text/csv', mbToBytes(10))).toBe(mbToBytes(10));
    });
  });

  describe('validateBedrockDocument - non-PDF types', () => {
    it('should accept CSV within 4.5MB limit', async () => {
      const fileSize = 2 * 1024 * 1024;
      const result = await validateBedrockDocument(fileSize, 'text/csv');

      expect(result.isValid).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it('should accept DOCX within 4.5MB limit', async () => {
      const fileSize = 3 * 1024 * 1024;
      const mimeType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
      const result = await validateBedrockDocument(fileSize, mimeType);

      expect(result.isValid).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it('should reject non-PDF document exceeding 4.5MB default limit', async () => {
      const fileSize = 5 * 1024 * 1024;
      const result = await validateBedrockDocument(fileSize, 'text/plain');

      expect(result.isValid).toBe(false);
      expect(result.error).toContain('4.5MB');
    });

    it('should allow configured limit higher than 4.5MB for non-PDF', async () => {
      const fileSize = 5 * 1024 * 1024;
      const configuredLimit = mbToBytes(512);
      const result = await validateBedrockDocument(
        fileSize,
        'text/html',
        undefined,
        configuredLimit,
      );

      expect(result.isValid).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it('should use configured limit when lower than provider limit for non-PDF', async () => {
      const fileSize = 3 * 1024 * 1024;
      const configuredLimit = mbToBytes(2);
      const result = await validateBedrockDocument(
        fileSize,
        'text/markdown',
        undefined,
        configuredLimit,
      );

      expect(result.isValid).toBe(false);
      expect(result.error).toContain('2.0MB');
    });

    it('should exempt Nova DOCX from 4.5MB limit', async () => {
      const fileSize = 10 * 1024 * 1024;
      const mimeType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
      const model = 'amazon.nova-pro-v1:0';
      const result = await validateBedrockDocument(fileSize, mimeType, undefined, undefined, model);

      expect(result.isValid).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it('should NOT exempt Claude 4+ DOCX from 4.5MB limit (only PDF exempt)', async () => {
      const fileSize = 5 * 1024 * 1024;
      const mimeType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
      const model = 'anthropic.claude-sonnet-4-20250514-v1:0';
      const result = await validateBedrockDocument(fileSize, mimeType, undefined, undefined, model);

      expect(result.isValid).toBe(false);
      expect(result.error).toContain('4.5MB');
    });

    it('should not run PDF header check on non-PDF types', async () => {
      const buffer = Buffer.from('NOT-A-PDF-HEADER-but-valid-csv-content');
      const result = await validateBedrockDocument(buffer.length, 'text/csv', buffer);

      expect(result.isValid).toBe(true);
    });

    it('should still run PDF header check when mimeType is application/pdf', async () => {
      const buffer = Buffer.alloc(1024);
      buffer.write('INVALID', 0);
      const result = await validateBedrockDocument(buffer.length, 'application/pdf', buffer);

      expect(result.isValid).toBe(false);
      expect(result.error).toContain('PDF header');
    });
  });

  describe('validatePdf - Google provider', () => {
    const provider = Providers.GOOGLE;

    it('should accept PDF within provider limit when no config provided', async () => {
      const pdfBuffer = createMockPdfBuffer(15);
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider);

      expect(result.isValid).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it('should reject PDF exceeding provider limit when no config provided', async () => {
      const pdfBuffer = createMockPdfBuffer(52);
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider);

      expect(result.isValid).toBe(false);
      expect(result.error).toContain('52MB');
      expect(result.error).toContain('50MB');
    });

    it('should use configured limit when it is lower than provider limit', async () => {
      const configuredLimit = 10 * 1024 * 1024; // 10MB
      const pdfBuffer = createMockPdfBuffer(15); // Between configured and provider limit
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider, configuredLimit);

      expect(result.isValid).toBe(false);
      expect(result.error).toContain('15MB');
      expect(result.error).toContain('10MB');
    });

    it('should allow configured limit higher than provider default', async () => {
      const configuredLimit = 100 * 1024 * 1024; // 100MB (higher than 50MB provider default)
      const pdfBuffer = createMockPdfBuffer(60); // Between provider default and configured limit
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider, configuredLimit);

      expect(result.isValid).toBe(true);
      expect(result.error).toBeUndefined();
    });
  });

  describe('validatePdf - VertexAI provider', () => {
    const provider = Providers.VERTEXAI;

    it('should accept PDF within provider limit', async () => {
      const pdfBuffer = createMockPdfBuffer(15);
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider);

      expect(result.isValid).toBe(true);
    });

    it('should respect configured limit', async () => {
      const configuredLimit = 10 * 1024 * 1024;
      const pdfBuffer = createMockPdfBuffer(15);
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider, configuredLimit);

      expect(result.isValid).toBe(false);
      expect(result.error).toContain('10MB');
    });
  });

  describe('validatePdf - Azure OpenAI provider', () => {
    const provider = Providers.AZURE;

    it('should accept PDF within OpenAI-like provider limit', async () => {
      const pdfBuffer = createMockPdfBuffer(8);
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider);

      expect(result.isValid).toBe(true);
    });

    it('should respect configured limit for Azure', async () => {
      const configuredLimit = 5 * 1024 * 1024;
      const pdfBuffer = createMockPdfBuffer(7);
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider, configuredLimit);

      expect(result.isValid).toBe(false);
    });
  });

  describe('validatePdf - Unsupported providers', () => {
    it('should return valid for providers without specific validation', async () => {
      const pdfBuffer = createMockPdfBuffer(100); // Very large file
      const provider = 'unsupported' as Providers;
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, provider);

      expect(result.isValid).toBe(true);
    });
  });

  describe('Edge cases', () => {
    it('treats zero-configured limit as no admin cap while preserving the provider limit', async () => {
      const configuredLimit = 0;
      const smallPdf = createMockPdfBuffer(1);
      const smallResult = await validatePdf(
        smallPdf,
        smallPdf.length,
        Providers.OPENAI,
        configuredLimit,
      );

      expect(smallResult.isValid).toBe(true);
      expect(smallResult.error).toBeUndefined();

      const oversizedPdf = createMockPdfBuffer(52);
      const oversizedResult = await validatePdf(
        oversizedPdf,
        oversizedPdf.length,
        Providers.OPENAI,
        configuredLimit,
      );

      expect(oversizedResult.isValid).toBe(false);
      expect(oversizedResult.error).toContain('50MB');
    });

    it('should handle very small PDF files', async () => {
      const pdfBuffer = Buffer.alloc(100);
      pdfBuffer.write('%PDF-1.4\n', 0);
      const result = await validatePdf(
        pdfBuffer,
        pdfBuffer.length,
        Providers.OPENAI,
        10 * 1024 * 1024,
      );

      expect(result.isValid).toBe(true);
    });

    it('should handle configured limit equal to provider limit', async () => {
      const configuredLimit = 10 * 1024 * 1024; // Same as OpenAI provider limit
      const pdfBuffer = createMockPdfBuffer(12);
      const result = await validatePdf(
        pdfBuffer,
        pdfBuffer.length,
        Providers.OPENAI,
        configuredLimit,
      );

      expect(result.isValid).toBe(false);
      expect(result.error).toContain('10MB');
    });

    it('should use provider limit when configured limit is undefined', async () => {
      const pdfBuffer = createMockPdfBuffer(52);
      const result = await validatePdf(pdfBuffer, pdfBuffer.length, Providers.OPENAI, undefined);

      expect(result.isValid).toBe(false);
      expect(result.error).toContain('50MB');
    });
  });

  describe('Bug reproduction - Original issue', () => {
    it('should reproduce the original bug scenario from issue description', async () => {
      /**
       * Original bug: User configures openAI.fileSizeLimit = 50MB in librechat.yaml
       * Uploads a 15MB PDF to OpenAI endpoint
       * Expected: Should be accepted (within 50MB config)
       * Actual (before fix): Rejected with "exceeds 10MB limit"
       */
      const configuredLimit = mbToBytes(50); // User configured 50MB
      const pdfBuffer = createMockPdfBuffer(15); // User uploads 15MB file

      const result = await validatePdf(
        pdfBuffer,
        pdfBuffer.length,
        Providers.OPENAI,
        configuredLimit,
      );

      /**
       * After fix: Should be accepted because configured limit (50MB) overrides
       * provider default (10MB), allowing for API changes
       */
      expect(result.isValid).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it('should allow user to set stricter limits than provider', async () => {
      /**
       * Use case: User wants to enforce stricter limits than provider allows
       * User configures openAI.fileSizeLimit = 5MB
       * Uploads a 7MB PDF to OpenAI endpoint
       * Expected: Should be rejected (exceeds 5MB configured limit)
       */
      const configuredLimit = mbToBytes(5); // User configured 5MB
      const pdfBuffer = createMockPdfBuffer(7); // User uploads 7MB file

      const result = await validatePdf(
        pdfBuffer,
        pdfBuffer.length,
        Providers.OPENAI,
        configuredLimit,
      );

      expect(result.isValid).toBe(false);
      expect(result.error).toContain('7MB');
      expect(result.error).toContain('5MB');
    });

    it('should allow upload within stricter user-configured limit', async () => {
      /**
       * User configures openAI.fileSizeLimit = 5MB
       * Uploads a 4MB PDF
       * Expected: Should be accepted
       */
      const configuredLimit = mbToBytes(5);
      const pdfBuffer = createMockPdfBuffer(4);

      const result = await validatePdf(
        pdfBuffer,
        pdfBuffer.length,
        Providers.OPENAI,
        configuredLimit,
      );

      expect(result.isValid).toBe(true);
      expect(result.error).toBeUndefined();
    });
  });

  describe('Video and Audio Validation with fileConfig', () => {
    /** Helper to create a mock video/audio buffer */
    const createMockMediaBuffer = (sizeInMB: number): Buffer => {
      const bytes = Math.floor(sizeInMB * 1024 * 1024);
      return Buffer.alloc(bytes);
    };

    describe('validateVideo - Google provider', () => {
      const provider = Providers.GOOGLE;

      it('should accept video within provider limit when no config provided', async () => {
        const videoBuffer = createMockMediaBuffer(15);
        const result = await validateVideo(videoBuffer, videoBuffer.length, provider);

        expect(result.isValid).toBe(true);
        expect(result.error).toBeUndefined();
      });

      it('should reject video exceeding provider limit when no config provided', async () => {
        const videoBuffer = createMockMediaBuffer(77);
        const result = await validateVideo(videoBuffer, videoBuffer.length, provider);

        expect(result.isValid).toBe(false);
        expect(result.error).toContain('77MB');
        expect(result.error).toContain('75MB');
      });

      it('should use configured limit when it is lower than provider limit', async () => {
        const configuredLimit = mbToBytes(10); // 10MB
        const videoBuffer = createMockMediaBuffer(15); // Between configured and provider limit
        const result = await validateVideo(
          videoBuffer,
          videoBuffer.length,
          provider,
          configuredLimit,
        );

        expect(result.isValid).toBe(false);
        expect(result.error).toContain('15MB');
        expect(result.error).toContain('10MB');
      });

      it('should allow configured limit higher than provider default', async () => {
        const configuredLimit = mbToBytes(200); // 200MB (higher than 75MB provider default)
        const videoBuffer = createMockMediaBuffer(120); // Between provider default and configured limit
        const result = await validateVideo(
          videoBuffer,
          videoBuffer.length,
          provider,
          configuredLimit,
        );

        expect(result.isValid).toBe(true);
        expect(result.error).toBeUndefined();
      });

      it('should accept video within lower configured limit', async () => {
        const configuredLimit = mbToBytes(8);
        const videoBuffer = createMockMediaBuffer(7);
        const result = await validateVideo(
          videoBuffer,
          videoBuffer.length,
          provider,
          configuredLimit,
        );

        expect(result.isValid).toBe(true);
        expect(result.error).toBeUndefined();
      });

      it('should reject videos that are too small', async () => {
        const videoBuffer = Buffer.alloc(5);
        const result = await validateVideo(videoBuffer, videoBuffer.length, provider);

        expect(result.isValid).toBe(false);
        expect(result.error).toContain('too small');
      });
    });

    describe('validateAudio - Google provider', () => {
      const provider = Providers.GOOGLE;

      it('should accept audio within provider limit when no config provided', async () => {
        const audioBuffer = createMockMediaBuffer(15);
        const result = await validateAudio(audioBuffer, audioBuffer.length, provider);

        expect(result.isValid).toBe(true);
        expect(result.error).toBeUndefined();
      });

      it('should reject audio exceeding provider limit when no config provided', async () => {
        const audioBuffer = createMockMediaBuffer(77);
        const result = await validateAudio(audioBuffer, audioBuffer.length, provider);

        expect(result.isValid).toBe(false);
        expect(result.error).toContain('77MB');
        expect(result.error).toContain('75MB');
      });

      it('should use configured limit when it is lower than provider limit', async () => {
        const configuredLimit = mbToBytes(10); // 10MB
        const audioBuffer = createMockMediaBuffer(15); // Between configured and provider limit
        const result = await validateAudio(
          audioBuffer,
          audioBuffer.length,
          provider,
          configuredLimit,
        );

        expect(result.isValid).toBe(false);
        expect(result.error).toContain('15MB');
        expect(result.error).toContain('10MB');
      });

      it('should allow configured limit higher than provider default', async () => {
        const configuredLimit = mbToBytes(200); // 200MB (higher than 75MB provider default)
        const audioBuffer = createMockMediaBuffer(120); // Between provider default and configured limit
        const result = await validateAudio(
          audioBuffer,
          audioBuffer.length,
          provider,
          configuredLimit,
        );

        expect(result.isValid).toBe(true);
        expect(result.error).toBeUndefined();
      });

      it('should accept audio within lower configured limit', async () => {
        const configuredLimit = mbToBytes(8);
        const audioBuffer = createMockMediaBuffer(7);
        const result = await validateAudio(
          audioBuffer,
          audioBuffer.length,
          provider,
          configuredLimit,
        );

        expect(result.isValid).toBe(true);
        expect(result.error).toBeUndefined();
      });

      it('should reject audio files that are too small', async () => {
        const audioBuffer = Buffer.alloc(5);
        const result = await validateAudio(audioBuffer, audioBuffer.length, provider);

        expect(result.isValid).toBe(false);
        expect(result.error).toContain('too small');
      });
    });

    describe('validateVideo and validateAudio - VertexAI provider', () => {
      const provider = Providers.VERTEXAI;

      it('should respect configured video limit for VertexAI', async () => {
        const configuredLimit = mbToBytes(10);
        const videoBuffer = createMockMediaBuffer(15);
        const result = await validateVideo(
          videoBuffer,
          videoBuffer.length,
          provider,
          configuredLimit,
        );

        expect(result.isValid).toBe(false);
        expect(result.error).toContain('10MB');
      });

      it('should respect configured audio limit for VertexAI', async () => {
        const configuredLimit = mbToBytes(10);
        const audioBuffer = createMockMediaBuffer(15);
        const result = await validateAudio(
          audioBuffer,
          audioBuffer.length,
          provider,
          configuredLimit,
        );

        expect(result.isValid).toBe(false);
        expect(result.error).toContain('10MB');
      });
    });

    describe('validateVideo and validateAudio - Unsupported providers', () => {
      it('should return valid for video from unsupported provider', async () => {
        const videoBuffer = createMockMediaBuffer(100);
        const provider = Providers.OPENAI;
        const result = await validateVideo(videoBuffer, videoBuffer.length, provider);

        expect(result.isValid).toBe(true);
      });

      it('should return valid for audio from unsupported provider', async () => {
        const audioBuffer = createMockMediaBuffer(100);
        const provider = Providers.OPENAI;
        const result = await validateAudio(audioBuffer, audioBuffer.length, provider);

        expect(result.isValid).toBe(true);
      });
    });
  });
});
