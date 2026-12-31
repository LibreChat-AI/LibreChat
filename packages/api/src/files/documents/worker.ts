/**
 * Reads one document and ends: the program of `@librechat/documents`.
 *
 * It takes `job.json` and `input` from the working directory and leaves `result.json` there. Apart
 * from those of its own package it opens no other file, it starts no other process and does not use
 * the network, so its caller can take all of that away. Limits on time and memory are the caller's
 * as well.
 */
import './dom';
import path from 'node:path';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { documentParserMimeTypes, excelMimeTypes } from 'librechat-data-provider';
import type { TPptxMetafileConfig } from 'librechat-data-provider';
import { DocumentReadError, EmptyExtractedTextError, UploadRefusalError } from '../upload/errors';
import { DOCUMENT_PARSER_MAX_FILE_SIZE, parseDocument, readPdfPages } from './crud';
import { createThreadMetafileConverter } from './thread';
import { SpreadsheetLimitError } from './workbook';
import { ZipBombError } from './zipSafety';

export type DocumentJob =
  | { operation: 'text'; name: string; mimeType: string }
  | {
      operation: 'preview';
      name: string;
      mimeType: string;
      /** The preview must not load its viewer from a CDN. */
      offline?: boolean;
      metafileLimits?: TPptxMetafileConfig;
    }
  | { operation: 'page-count' };

export interface DocumentSegment {
  kind: 'page' | 'document';
  /** Counted from 1. */
  index: number;
  text: string;
}

export type DocumentErrorCode =
  | 'INPUT_LIMIT'
  | 'DECOMPRESSION_LIMIT'
  | 'STRUCTURE_LIMIT'
  | 'ENCRYPTED_DOCUMENT'
  | 'EMPTY_OUTPUT'
  | 'UNSUPPORTED_FORMAT'
  | 'INVALID_DOCUMENT';

export type DocumentResult =
  | { ok: true; segments: DocumentSegment[] }
  | { ok: true; html: string }
  | { ok: true; pages: number }
  | { ok: false; code: DocumentErrorCode };

const INPUT = 'input';
const PDF = 'application/pdf';
const ODS = 'application/vnd.oasis.opendocument.spreadsheet';

const fail = (code: DocumentErrorCode): DocumentResult => ({ ok: false, code });

function codeOf(error: unknown): DocumentErrorCode {
  if (error instanceof ZipBombError) {
    return 'DECOMPRESSION_LIMIT';
  }
  if (error instanceof SpreadsheetLimitError) {
    return 'STRUCTURE_LIMIT';
  }
  if (error instanceof UploadRefusalError) {
    if (
      error.code === 'INPUT_LIMIT' ||
      error.code === 'DECOMPRESSION_LIMIT' ||
      error.code === 'STRUCTURE_LIMIT' ||
      error.code === 'UNSUPPORTED_FORMAT'
    ) {
      return error.code;
    }
  }
  if (error instanceof DocumentReadError) {
    return error.code === 'ENCRYPTED_DOCUMENT' ? 'ENCRYPTED_DOCUMENT' : 'INVALID_DOCUMENT';
  }
  if (
    error instanceof EmptyExtractedTextError ||
    (error instanceof Error && error.message === 'No text found in document')
  ) {
    return 'EMPTY_OUTPUT';
  }
  if (error instanceof Error && error.name === 'PasswordException') {
    return 'ENCRYPTED_DOCUMENT';
  }
  return 'INVALID_DOCUMENT';
}

/** pdf.js looks for this global before it looks for a worker file, which a bundle does not have. */
async function preparePdf(): Promise<void> {
  const pdfjsWorker = await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
  Object.assign(globalThis, { pdfjsWorker });
}

async function readText(name: string, mimeType: string): Promise<DocumentResult> {
  if (!documentParserMimeTypes.some((type) => type.test(mimeType))) {
    return fail('UNSUPPORTED_FORMAT');
  }
  const { size } = await stat(INPUT);
  if (size > DOCUMENT_PARSER_MAX_FILE_SIZE) {
    return fail('INPUT_LIMIT');
  }
  if (mimeType === PDF) {
    await preparePdf();
    const pages = await readPdfPages(INPUT, path.join(__dirname, 'cmaps'));
    return pages.some((text) => text.trim())
      ? { ok: true, segments: pages.map((text, i) => ({ kind: 'page', index: i + 1, text })) }
      : fail('EMPTY_OUTPUT');
  }
  let text: string;
  if (excelMimeTypes.test(mimeType) || mimeType === ODS) {
    const { readSpreadsheet } = await import('./excel');
    text = await readSpreadsheet(INPUT);
  } else {
    const file = { path: INPUT, size, mimetype: mimeType, originalname: name };
    ({ text } = await parseDocument({ file }));
  }
  return text.trim()
    ? { ok: true, segments: [{ kind: 'document', index: 1, text }] }
    : fail('EMPTY_OUTPUT');
}

async function renderPreview(
  job: Extract<DocumentJob, { operation: 'preview' }>,
): Promise<DocumentResult> {
  if (job.offline) {
    process.env.OFFICE_PREVIEW_DISABLE_CDN = 'true';
  }
  const { bufferToOfficeHtml } = await import('./html');
  const html = await bufferToOfficeHtml(await readFile(INPUT), job.name, job.mimeType, {
    metafileLimits: job.metafileLimits,
    metafileConverter: createThreadMetafileConverter(path.join(__dirname, 'emf-thread.cjs')),
  });
  return html === null ? fail('UNSUPPORTED_FORMAT') : { ok: true, html };
}

async function countPages(): Promise<DocumentResult> {
  await preparePdf();
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const { numPages } = await getDocument({
    data: new Uint8Array(await readFile(INPUT)),
    isEvalSupported: false,
    disableFontFace: true,
    useSystemFonts: false,
    useWasm: false,
    verbosity: 0,
  }).promise;
  return { ok: true, pages: numPages };
}

function run(job: DocumentJob): Promise<DocumentResult> {
  switch (job.operation) {
    case 'text':
      return readText(job.name, job.mimeType);
    case 'preview':
      return renderPreview(job);
    case 'page-count':
      return countPages();
  }
}

async function main(): Promise<void> {
  const job: DocumentJob = JSON.parse(await readFile('job.json', 'utf8'));
  const result = await run(job).catch((error: unknown) => fail(codeOf(error)));
  await writeFile('result.json', JSON.stringify(result));
}

void main().then(
  () => process.exit(0),
  () => process.exit(1),
);
