import { z } from 'zod';
import { lookup } from 'node:dns';
import { request } from 'node:http';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { logger } from '@librechat/data-schemas';
import { request as secureRequest } from 'node:https';
import { excelMimeTypes, megabyte } from 'librechat-data-provider';
import type { TExtractionServiceConfig, TPptxMetafileConfig } from 'librechat-data-provider';
import type { IncomingMessage, OutgoingHttpHeaders } from 'node:http';
import type { LookupFunction } from 'node:net';
import type { OfficeHtmlBucket } from './html';
import type { DocumentText } from './pages';
import { joinPdfPages } from './pages';

/** A text of 15 MB can take more than twice its size as JSON. */
const MAX_RESPONSE_BYTES = 64 * megabyte;

const OPERATIONS = {
  text: { path: '/v1/extract-text', name: 'document.extract-text' },
  preview: { path: '/v1/preview', name: 'document.preview' },
  pages: { path: '/v1/pdf-page-count', name: 'document.pdf-page-count' },
} as const;
type Operation = keyof typeof OPERATIONS;

const answer = z.object({
  version: z.literal(1),
  operation: z.string(),
  inputSha256: z.string(),
});
const textAnswer = z.union([
  answer.extend({
    segments: z.array(z.object({ kind: z.enum(['page', 'document']), text: z.string() })).min(1),
  }),
  answer.extend({ segments: z.undefined().optional(), text: z.string() }),
]);
const previewAnswer = answer.extend({ html: z.string().min(1) });
const pagesAnswer = answer.extend({ pages: z.number().int().positive() });
const errorAnswer = z.object({ error: z.object({ code: z.string() }) });
const capabilitiesAnswer = z.object({
  version: z.literal(1),
  operations: z.record(z.string(), z.object({ path: z.string() })),
  limits: z.object({ concurrency: z.number(), deadlineMs: z.number() }),
  isolation: z.object({ landlock: z.number() }),
});
export type ExtractionCapabilities = z.infer<typeof capabilitiesAnswer>;

/** What the service answers about the document itself. Anything else is about the service. */
const DOCUMENT_CODES: ReadonlySet<string> = new Set([
  'INPUT_LIMIT',
  'OUTPUT_LIMIT',
  'DECOMPRESSION_LIMIT',
  'STRUCTURE_LIMIT',
  'RESOURCE_LIMIT',
  'DEADLINE',
  'EMPTY_OUTPUT',
  'ENCRYPTED_DOCUMENT',
  'UNSUPPORTED_FORMAT',
  'INVALID_DOCUMENT',
]);

/** `UNAVAILABLE`, `BUSY`, or one of the codes that describe a document. */
export class ExtractionError extends Error {
  constructor(
    readonly code: string,
    /** What went wrong with the service, for the log. Never anything from a document. */
    readonly reason?: string,
  ) {
    super(`Document extraction failed (${reason ?? code})`);
    this.name = 'ExtractionError';
  }
}

export interface ExtractionClient {
  text(input: Buffer, mimeType: string, signal?: AbortSignal): Promise<DocumentText>;
  preview(
    input: Buffer,
    bucket: OfficeHtmlBucket,
    options?: { metafileLimits?: TPptxMetafileConfig; offline?: boolean },
    signal?: AbortSignal,
  ): Promise<string>;
  pages(input: Buffer, signal?: AbortSignal): Promise<number>;
  capabilities(signal?: AbortSignal): Promise<ExtractionCapabilities>;
}

/** Spreadsheets of every kind are told apart by their content, so one name stands for all. */
const PREVIEW_FORMATS: Readonly<Record<OfficeHtmlBucket, string>> = {
  docx: 'docx',
  csv: 'csv',
  spreadsheet: 'xlsx',
  presentation: 'pptx',
};
const TEXT_FORMATS: Readonly<Record<string, string>> = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.oasis.opendocument.text': 'odt',
  'application/vnd.oasis.opendocument.spreadsheet': 'ods',
};

/** A closed container network can fail the whole lookup over a missing IPv6 answer. */
const resolveHost: LookupFunction = (host, options, done) =>
  lookup(host, { ...options, family: 4 }, (error, address, family) =>
    error ? lookup(host, { ...options, family: 6 }, done) : done(null, address, family),
  );

/** Why a request failed, without any content: a code of Node, or nothing more than its name. */
function reasonOf(error: unknown): string {
  if (!(error instanceof Error)) {
    return 'unknown';
  }
  return 'code' in error && typeof error.code === 'string' ? error.code : error.name;
}

function read(res: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    res.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_RESPONSE_BYTES) {
        res.destroy(new Error('RESPONSE_LIMIT'));
        return;
      }
      chunks.push(chunk);
    });
    res.once('error', reject);
    res.once('end', () => resolve(Buffer.concat(chunks, size)));
  });
}

/**
 * Talks to the extraction service. It never tries a second time, never reads the document itself,
 * and reads the token for every request, so a new token needs no restart.
 */
export function createExtractionClient({
  url,
  tokenFile,
  deadlineMs,
}: TExtractionServiceConfig): ExtractionClient {
  const endpoint = new URL(url);
  /* Not `fetch`, which a configured proxy would carry out of the private network. */
  const open = endpoint.protocol === 'https:' ? secureRequest : request;

  const unavailable = (reason: string): ExtractionError =>
    new ExtractionError('UNAVAILABLE', `${endpoint.origin}: ${reason}`);

  async function send(
    path: string,
    signal?: AbortSignal,
    input?: Buffer,
    headers?: OutgoingHttpHeaders,
  ): Promise<unknown> {
    const deadline = AbortSignal.timeout(deadlineMs);
    const either = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let status: number | undefined;
    let body: unknown;
    try {
      const token = (await readFile(tokenFile, { encoding: 'utf8', signal: either })).trim();
      const res = await new Promise<{ status?: number; bytes: Buffer }>((resolve, reject) => {
        const req = open(
          new URL(path, endpoint),
          {
            method: input ? 'POST' : 'GET',
            agent: false,
            lookup: resolveHost,
            signal: either,
            headers: {
              Authorization: `Bearer ${token}`,
              ...(input && {
                'Content-Type': 'application/octet-stream',
                'Content-Length': input.length,
                'X-Extraction-Version': '1',
              }),
              ...headers,
            },
          },
          (message) => {
            read(message).then((bytes) => resolve({ status: message.statusCode, bytes }), reject);
          },
        );
        req.once('error', reject);
        req.end(input);
      });
      status = res.status;
      body = JSON.parse(res.bytes.toString('utf8'));
    } catch (error) {
      /* The caller gave up, or its own time limit passed. That says nothing about the service. */
      if (signal?.aborted) {
        throw new ExtractionError('DEADLINE');
      }
      throw unavailable(deadline.aborted ? 'time limit' : reasonOf(error));
    }
    if (status === 200) {
      return body;
    }
    const code = errorAnswer.safeParse(body).data?.error.code;
    if (code === 'BUSY' || (code && DOCUMENT_CODES.has(code))) {
      throw new ExtractionError(code);
    }
    throw unavailable(`status ${status}`);
  }

  async function ask<T extends z.infer<typeof answer>>(
    operation: Operation,
    schema: z.ZodType<T>,
    input: Buffer,
    headers: OutgoingHttpHeaders,
    signal?: AbortSignal,
  ): Promise<T> {
    if (!input.length) {
      throw new ExtractionError('EMPTY_OUTPUT');
    }
    const { path, name } = OPERATIONS[operation];
    const parsed = schema.safeParse(await send(path, signal, input, headers));
    if (
      !parsed.success ||
      parsed.data.operation !== name ||
      parsed.data.inputSha256 !== createHash('sha256').update(input).digest('hex')
    ) {
      throw unavailable('unexpected answer');
    }
    return parsed.data;
  }

  /** `ask`, with a line in the log when the service is what failed. */
  async function run<T extends z.infer<typeof answer>>(
    ...params: Parameters<typeof ask<T>>
  ): Promise<T> {
    try {
      return await ask(...params);
    } catch (error) {
      if (error instanceof ExtractionError && error.reason) {
        logger.error(`[extraction] The document service did not answer, ${error.reason}`);
      }
      throw error;
    }
  }

  return {
    async text(input, mimeType, signal) {
      const format = excelMimeTypes.test(mimeType) ? 'xlsx' : TEXT_FORMATS[mimeType];
      if (!format) {
        throw new ExtractionError('UNSUPPORTED_FORMAT');
      }
      const headers = { 'X-Extraction-Format': format };
      const result = await run('text', textAnswer, input, headers, signal);
      const { segments } = result;
      if (!segments) return { text: result.text };
      if (format === 'pdf' && segments.every(({ kind }) => kind === 'page')) {
        return joinPdfPages(segments.map(({ text }) => text));
      }
      return {
        text: segments.map(({ kind, text }) => (kind === 'page' ? text + '\n' : text)).join(''),
      };
    },
    async preview(input, bucket, { metafileLimits, offline } = {}, signal) {
      const headers = {
        'X-Extraction-Format': PREVIEW_FORMATS[bucket],
        ...(offline && { 'X-Extraction-Offline': '1' }),
        ...(metafileLimits && { 'X-Extraction-Metafile-Limits': JSON.stringify(metafileLimits) }),
      };
      return (await run('preview', previewAnswer, input, headers, signal)).html;
    },
    async pages(input, signal) {
      const headers = { 'X-Extraction-Format': 'pdf' };
      return (await run('pages', pagesAnswer, input, headers, signal)).pages;
    },
    async capabilities(signal) {
      const parsed = capabilitiesAnswer.safeParse(await send('/v1/capabilities', signal));
      const offered = Object.keys(parsed.data?.operations ?? {});
      if (
        !parsed.success ||
        !Object.values(OPERATIONS).every(({ name }) => offered.includes(name))
      ) {
        throw unavailable('it is not a version this LibreChat can use');
      }
      return parsed.data;
    },
  };
}
