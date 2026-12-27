import { Providers } from '@librechat/agents';
import { logger } from '@librechat/data-schemas';
import {
  EModelEndpoint,
  isOpenAILikeProvider,
  isBedrockDocumentType,
  bedrockDocumentFormats,
  isNativelyReadableText,
  isAnthropicDocumentType,
  isDocumentSupportedProvider,
  isAnthropicTextDocumentType,
  mergeFileConfig,
} from 'librechat-data-provider';
import type { BedrockDocumentFormat } from 'librechat-data-provider';
import type { PdfPageCountConfig } from 'librechat-data-provider';
import type { IMongoFile } from '@librechat/data-schemas';
import type {
  DocumentBlock,
  SharedDocumentBlock,
  AnthropicDocumentBlock,
  OpenAITextDocumentBlock,
  AttachmentOmissionReason,
  OmittedAttachment,
  StrategyFunctions,
  DocumentResult,
} from '~/types';
import type { ValidationResult } from '~/files/validation';
import type { ReachableAgent } from '~/agents/traversal';
import type { MissingAttachmentHandler } from './utils';
import type { TextCaller } from '~/files/context';
import type { TurnCaller } from '~/agents/scope';
import {
  pdfPages,
  countPdfPages,
  validatePdf,
  validateBedrockDocument,
  getBedrockDocumentLimit,
  getAnthropicPdfPageLimit,
} from '~/files/validation';
import {
  getFileStream,
  AttachmentSizeError,
  skipMissingAttachment,
  getConfiguredFileSizeLimit,
  isConfiguredProviderMediaType,
} from './utils';
import {
  CONTENT_TRAVERSAL_MAX_DEPTH,
  CONTENT_TRAVERSAL_MAX_NODES,
  ContentTraversalLimitError,
} from '~/protection/adapters/nested';
import { isGeneratedFileContext } from '~/files/upload/routing';
import { usesVertexAI } from '~/endpoints/anthropic/vertex';
import { configuredRequestBudget } from '~/utils/timeouts';
import { processTextWithTokenLimit } from '~/utils/text';
import { someReachableAgent } from '~/agents/traversal';
import { getSafeErrorMetadata } from '~/utils/errors';
import { isProviderEndpoint } from '~/files/route';
import { isBinaryBuffer } from '~/skills/binary';
import { runGuardedEncode } from './memoryGuard';
import { countTokens } from '~/utils/tokenizer';

export class DocumentValidationError extends Error {}

/** Whether this agent's wire protocol carries document blocks. */
export function supportsDocumentInput(
  provider?: string,
  useResponsesApi?: boolean | null,
): boolean {
  return (
    isDocumentSupportedProvider(provider) ||
    (provider === Providers.AZURE && useResponsesApi === true)
  );
}

export type DocumentInputFile = Pick<
  IMongoFile,
  | 'file_id'
  | 'temp_file_id'
  | 'filename'
  | 'filepath'
  | 'storageKey'
  | 'source'
  | 'bytes'
  | 'type'
  | 'metadata'
> & {
  context?: IMongoFile['context'];
};

/** Whether this file was produced by code execution or another tool rather than uploaded. */
export function isGeneratedFile(file: {
  context?: string | null;
  metadata?: object | null;
}): boolean {
  if (isGeneratedFileContext(file.context)) {
    return true;
  }
  const metadata = file.metadata as
    | { codeOutput?: unknown; runFile?: unknown; mcpFileTransfer?: unknown }
    | null
    | undefined;
  return (
    metadata?.codeOutput != null || metadata?.runFile != null || metadata?.mcpFileTransfer != null
  );
}

function normalizeMimeType(mimeType: string | null | undefined): string {
  return (mimeType ?? '').split(';', 1)[0].trim().toLowerCase();
}

/** Whether a generated file is a non-PDF binary that OpenAI Chat Completions rejects as a file part. */
function isUnsupportedGeneratedChatCompletionsDocument(file: DocumentInputFile): boolean {
  if (!isGeneratedFile(file)) {
    return false;
  }
  const mimeType = normalizeMimeType(file.type);
  return mimeType !== 'application/pdf' && !isNativelyReadableText(mimeType);
}

/** Whether this call targets OpenAI-compatible Chat Completions (not Responses API, Azure, or Claude). */
function isOpenAIChatCompletions(
  provider: string,
  useResponsesApi?: boolean | null,
  model?: string | null,
): boolean {
  return (
    !useResponsesApi &&
    isOpenAILikeProvider(provider) &&
    provider !== Providers.AZURE &&
    !usesAnthropicDocumentCapabilities(provider, model)
  );
}

/** The longest document name LibreChat sends to Bedrock. */
const BEDROCK_DOCUMENT_NAME_LIMIT = 200;

/**
 * The MIME type the agents SDK's Converse converter reads each document format from. An upload
 * can carry an alias (`application/csv`) that the converter does not list, so the block names
 * the format through its canonical type.
 */
const BEDROCK_DOCUMENT_MIME_TYPES: Record<BedrockDocumentFormat, string> = {
  pdf: 'application/pdf',
  csv: 'text/csv',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  html: 'text/html',
  txt: 'text/plain',
  md: 'text/markdown',
};

/** A content part of a formatted message, as far as document naming needs to read it. */
export interface PayloadContentPart {
  type?: string;
  /** A native Converse document, as imported conversations can still carry. */
  document?: { name?: string };
  /** A standard file block, as `encodeAndFormatDocuments` builds for Bedrock. */
  metadata?: { name?: string };
  /** A replayed steer's own content, stamped for the formatter (`stampSteerPartMedia`). */
  media?: PayloadContentPart[];
}

/** The name Bedrock sees for a part that becomes a Converse document. */
function getDocumentName(part: PayloadContentPart | undefined): string | undefined {
  if (part?.type === 'document') {
    return part.document?.name;
  }
  return part?.type === 'file' ? part.metadata?.name : undefined;
}

function withDocumentName(part: PayloadContentPart, name: string): PayloadContentPart {
  return part.type === 'document'
    ? { ...part, document: { ...part.document, name } }
    : { ...part, metadata: { ...part.metadata, name } };
}

/** Hands out each name once, sharing suffix progress between colliding truncated prefixes. */
function createDocumentNamer(): (name: string) => string {
  const used = new Set<string>();
  const nextIndex = new Map<string, number>();
  return (input) => {
    const original = input.slice(0, BEDROCK_DOCUMENT_NAME_LIMIT);
    let name = original;
    let index = 2;
    while (used.has(name.toLowerCase())) {
      const suffix = ` (${index})`;
      const prefix = original.slice(0, BEDROCK_DOCUMENT_NAME_LIMIT - suffix.length).trimEnd();
      const key = `${suffix.length}:${prefix.toLowerCase()}`;
      const next = nextIndex.get(key);
      if (next != null && next > index) {
        index = next;
        continue;
      }
      name = `${prefix}${suffix}`;
      nextIndex.set(key, ++index);
    }
    used.add(name.toLowerCase());
    return name;
  };
}

/** The parts with every Bedrock document renamed by `nameOf`; the same array when none changed. */
function renameDocumentParts(
  parts: PayloadContentPart[],
  nameOf: (name: string) => string,
  budget: { remaining: number },
  depth = 0,
): PayloadContentPart[] {
  if (depth > CONTENT_TRAVERSAL_MAX_DEPTH || parts.length > budget.remaining) {
    throw new ContentTraversalLimitError();
  }
  budget.remaining -= parts.length;
  let renamed: PayloadContentPart[] | undefined;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    let next = part;
    const original = getDocumentName(part);
    if (typeof original === 'string') {
      const name = nameOf(original);
      next = name === original ? part : withDocumentName(part, name);
    } else if (Array.isArray(part?.media)) {
      const media = renameDocumentParts(part.media, nameOf, budget, depth + 1);
      next = media === part.media ? part : { ...part, media };
    }
    if (next !== part) {
      renamed ??= [...parts];
      renamed[i] = next;
    }
  }
  return renamed ?? parts;
}

/** An agent that reads a formatted history, with the parameters its initialization resolved. */
export interface DocumentRecipient extends ReachableAgent<DocumentRecipient> {
  readonly provider?: string;
  readonly endpoint?: string | null;
  readonly model?: string | null;
  readonly vision?: boolean;
  readonly text_only?: boolean | null;
  readonly model_parameters?: {
    readonly model?: string | null;
    readonly useResponsesApi?: boolean | null;
  } | null;
}

function isBedrockRecipient({ provider }: DocumentRecipient): boolean {
  return provider === Providers.BEDROCK;
}

function hasBedrockRecipient(recipients: Iterable<DocumentRecipient>): boolean {
  return someReachableAgent(recipients, isBedrockRecipient);
}

/**
 * Bedrock rejects a request in which two documents share a name, and every turn resends the
 * documents of earlier turns (and of steers replayed with their attachments), so two uploads with
 * the same filename would fail every later turn of the conversation. Renames each repeat across the
 * formatted payload in conversation order (`report`, `report (2)`), leaving the first occurrence,
 * every other kind of part, and the parts themselves untouched: a message whose documents change
 * gets a new content array. Names compare case-insensitively, as the restriction is not
 * documented to be case-sensitive. Recipient metadata includes lazy children and graph
 * members without resolving them. Only runs with a Bedrock recipient need naming;
 * Structural limits apply per message, not to the lifetime of the conversation.
 */
export function dedupeDocumentNames(
  messages: Array<{ content?: string | PayloadContentPart[] | null }>,
  recipients?: Iterable<DocumentRecipient>,
): void {
  if (recipients != null && !hasBedrockRecipient(recipients)) {
    return;
  }
  const nameOf = createDocumentNamer();
  for (const message of messages) {
    if (message == null) {
      throw new ContentTraversalLimitError();
    }
    if (!Array.isArray(message.content)) {
      continue;
    }
    const budget = { remaining: CONTENT_TRAVERSAL_MAX_NODES - 1 };
    const content = renameDocumentParts(message.content, nameOf, budget);
    if (content !== message.content) {
      message.content = content;
    }
  }
}

/** Anthropic only accepts PDFs as base64 documents; textual types must use a text source */
function getAnthropicDocumentSource(
  mimeType: string,
  content: string,
): AnthropicDocumentBlock['source'] | null {
  if (isAnthropicTextDocumentType(mimeType)) {
    return {
      type: 'text',
      media_type: 'text/plain',
      data: Buffer.from(content, 'base64').toString('utf8'),
    };
  }

  if (mimeType === 'application/pdf') {
    return {
      type: 'base64',
      media_type: mimeType,
      data: content,
    };
  }

  return null;
}

/**
 * Whether the model behind this provider is Claude, which accepts only PDFs as base64
 * documents. OpenAI-compatible gateways report an OpenAI-like provider for Claude models.
 */
function usesAnthropicDocumentCapabilities(provider: string, model?: string | null): boolean {
  return (
    provider === Providers.ANTHROPIC ||
    (isOpenAILikeProvider(provider) && (model?.toLowerCase().includes('claude') ?? false))
  );
}

const isGoogleProvider = (provider: Providers): boolean =>
  provider === Providers.GOOGLE || provider === Providers.VERTEXAI;

/**
 * Whether the model behind this provider is Gemini, which rejects inline Office documents
 * and textual `application/*` types (JSON, SQL) with a 400. OpenAI-compatible gateways
 * report an OpenAI-like provider for Gemini models.
 */
function usesGeminiDocumentCapabilities(provider: Providers, model?: string): boolean {
  return (
    isGoogleProvider(provider) ||
    (isOpenAILikeProvider(provider) && (model?.toLowerCase().includes('gemini') ?? false))
  );
}

/**
 * Textual types that OpenAI-compatible gateways reject as a `file` part on either API shape
 * (Azure OpenAI answers 400 "Invalid file data" for these), so they go as text unless the
 * endpoint lists them.
 */
const textPartApplicationTypes = new Set([
  'application/sql',
  'application/x-sh',
  'application/xml',
]);

/**
 * Whether a document goes as a text part because the endpoint's own `supportedMimeTypes`
 * does not list it. Gemini accepts `text/*` inline but rejects every textual
 * `application/*` type (JSON, YAML, XML, SQL, CoffeeScript). OpenAI chat completions
 * accepts only PDF as `file.file_data` and answers 400 for `text/plain`, CSV, HTML and
 * JSON, while Azure OpenAI accepts those; a text part is read by both. The responses API
 * documents textual `input_file` types, so it keeps them. "Textual" is the same
 * classification that routes a file to the provider (`isNativelyReadableText`).
 */
function sendsAsTextWithoutOptIn(
  provider: Providers,
  mimeType: string,
  useResponsesApi: boolean | undefined,
  model?: string,
): boolean {
  if (usesGeminiDocumentCapabilities(provider, model)) {
    return !mimeType.startsWith('text/') && isNativelyReadableText(mimeType);
  }
  if (textPartApplicationTypes.has(mimeType)) {
    return true;
  }
  return !useResponsesApi && isNativelyReadableText(mimeType);
}

/** A textual document as a text part, which every provider reads as it is. */
function formatTextDocument(content: string, filename = 'document'): OpenAITextDocumentBlock {
  return {
    type: 'text',
    text: `File: "${filename}"\n\n${Buffer.from(content, 'base64').toString('utf8')}`,
  };
}

/** Bedrock accepts only letters, digits, whitespace, hyphens, parentheses and brackets. */
function getBedrockDocumentName(filename?: string): string {
  return (filename || 'document')
    .replace(/[^a-zA-Z0-9\s\-()[\]]/g, '_')
    .slice(0, BEDROCK_DOCUMENT_NAME_LIMIT);
}

/** Which block an agent's provider path builds for a document (see `formatDocumentBlock`). */
function getDocumentFormat(
  provider: string,
  useResponsesApi?: boolean | null,
  model?: string | null,
): string {
  if (provider === Providers.GOOGLE || provider === Providers.VERTEXAI) {
    return Providers.GOOGLE;
  }
  if (
    provider === Providers.ANTHROPIC ||
    provider === Providers.BEDROCK ||
    !supportsDocumentInput(provider, useResponsesApi)
  ) {
    return provider;
  }
  if (useResponsesApi) {
    return 'responses';
  }
  return usesAnthropicDocumentCapabilities(provider, model) ? 'claude' : 'completions';
}

/**
 * Whether this agent reads a document inside a tool result. Every other provider path sends the
 * result as text there, so the model would get the document's base64 data.
 */
export function supportsToolResultDocument(
  provider?: string,
  useResponsesApi?: boolean | null,
): boolean {
  if (provider == null) {
    return false;
  }
  const format = getDocumentFormat(provider, useResponsesApi);
  return format === 'responses' || format === Providers.ANTHROPIC || format === Providers.BEDROCK;
}

/**
 * The document formats of every agent that reads the history: the primary agent's and those of
 * its chain, handoff and added-conversation agents. Subagents see only their task and receive
 * their files through the run file encoder, so they never read these blocks.
 */
function getReaderFormats(
  primary: string,
  recipients: Iterable<DocumentRecipient> = [],
): Set<string> {
  const formats = new Set([primary]);
  for (const recipient of recipients) {
    if (recipient?.provider == null) {
      continue;
    }
    const params = recipient.model_parameters;
    formats.add(
      getDocumentFormat(
        recipient.provider,
        params?.useResponsesApi,
        params?.model ?? recipient.model,
      ),
    );
  }
  return formats;
}

/**
 * A document block every agent of a shared history can read. The agents SDK converts a standard
 * file block into each agent's own document format before its request, leaving it out where the
 * provider cannot read the type, and a text part reads the same everywhere.
 */
function formatSharedDocumentBlock(
  mimeType: string,
  content: string,
  filename: string | undefined,
  isGenerated = false,
): SharedDocumentBlock | OpenAITextDocumentBlock {
  if (isAnthropicTextDocumentType(mimeType) || (isGenerated && isNativelyReadableText(mimeType))) {
    return formatTextDocument(content, filename);
  }
  return {
    type: 'file',
    source_type: 'base64',
    mime_type: mimeType,
    data: content,
    metadata: {
      name: getBedrockDocumentName(filename),
      filename: filename ?? 'document',
      ...(filename ? { context: `File: "${filename}"` } : {}),
      citations: { enabled: true },
    },
  };
}

/**
 * A document for a tool result. The agents SDK measures a shared PDF block as a file there, but
 * Anthropic's own PDF block as ordinary content, which it drops at a far smaller size.
 */
export function formatToolResultDocument(block: DocumentBlock, filename?: string): DocumentBlock {
  if (block.type !== 'document' || block.source.type !== 'base64') {
    return block;
  }
  const shared = formatSharedDocumentBlock(block.source.media_type, block.source.data, filename);
  return pdfPages in block ? Object.assign(shared, { [pdfPages]: block[pdfPages] }) : shared;
}

/**
 * The agents SDK hands Bedrock every block unconverted, so a shared history that a Bedrock agent
 * reads leaves out binary types outside Bedrock's document formats instead of failing its turns.
 */
function filterSharedDocumentFiles(
  files: DocumentInputFile[],
  formats: Set<string>,
): DocumentInputFile[] {
  if (formats.size < 2) {
    return files;
  }
  let current = files;
  if (formats.has(Providers.BEDROCK)) {
    const readable: DocumentInputFile[] = [];
    const skipped: string[] = [];
    for (const file of current) {
      if (isAnthropicTextDocumentType(file.type) || isBedrockDocumentType(file.type)) {
        readable.push(file);
      } else {
        skipped.push(`"${file.filename}" (${file.type})`);
      }
    }
    if (skipped.length) {
      logger.warn(
        `Skipping attachment(s) a Bedrock agent in this conversation cannot read: ${skipped.join(', ')}`,
      );
    }
    current = readable;
  }
  if (formats.has('completions')) {
    const readable: DocumentInputFile[] = [];
    const skipped: string[] = [];
    for (const file of current) {
      if (isUnsupportedGeneratedChatCompletionsDocument(file)) {
        skipped.push(`"${file.filename}" (${file.type})`);
      } else {
        readable.push(file);
      }
    }
    if (skipped.length) {
      logger.warn(
        `Skipping generated binary attachment(s) unsupported by OpenAI Chat Completions: ${skipped.join(', ')}`,
      );
    }
    current = readable;
  }
  return current;
}

/** The limits one provider checks before it takes a document. */
interface DocumentCheck {
  provider: Providers;
  endpoint?: string;
  model?: string;
  fileSizeLimit?: number;
}

/** Bedrock and Anthropic limits depend on the model, so other providers' checks ignore it. A custom
 * endpoint's own limits differ from the provider's. */
const getCheckKey = ({ provider, endpoint, model, fileSizeLimit }: DocumentCheck): string => {
  let modelKey = '';
  if (provider === Providers.BEDROCK) {
    modelKey = model ?? '';
  } else if (provider === Providers.ANTHROPIC) {
    modelKey = String(getAnthropicPdfPageLimit(model));
  }
  const ownEndpoint = isProviderEndpoint(endpoint ?? provider);
  return `${provider}:${ownEndpoint}:${modelKey}:${fileSizeLimit ?? ''}`;
};

/**
 * The checks of the other agents reading the history that differ from the primary agent's own. A
 * document one of them refuses fails the turn with that provider's reason, as the primary agent's
 * checks do, instead of failing that agent's request on this turn and every later one that resends
 * the file.
 */
function getReaderChecks(
  req: TurnCaller,
  primary: DocumentCheck,
  recipients: readonly DocumentRecipient[],
): DocumentCheck[] {
  const checks = new Map<string, DocumentCheck>();
  for (const recipient of recipients) {
    if (recipient?.provider == null) {
      continue;
    }
    const provider = recipient.provider as Providers;
    const endpoint = recipient.endpoint ?? undefined;
    const check: DocumentCheck = {
      provider,
      endpoint,
      model: recipient.model_parameters?.model ?? recipient.model ?? undefined,
      fileSizeLimit: getConfiguredFileSizeLimit(req, { provider, endpoint }),
    };
    checks.set(getCheckKey(check), check);
  }
  checks.delete(getCheckKey(primary));
  return [...checks.values()];
}

/**
 * Applies the readers' checks to one document, as the primary agent's apply: their provider's PDF
 * checks, Bedrock's document limits, and otherwise their configured size limit.
 */
async function validateForReaders(
  checks: readonly DocumentCheck[],
  mimeType: string,
  size: number,
  buffer?: Buffer,
  pdfPageCount?: PdfPageCountConfig,
  vertex?: boolean,
): Promise<number | undefined> {
  let pages: number | undefined;
  const isPdf = mimeType === 'application/pdf';
  for (const { provider, endpoint, model, fileSizeLimit } of checks) {
    let validation: ValidationResult | undefined;
    if (isPdf && buffer) {
      const route = { endpoint, vertex };
      const pdf = await validatePdf(
        buffer,
        size,
        provider,
        fileSizeLimit,
        model,
        pdfPageCount,
        route,
      );
      pages ??= pdf.pageCount;
      validation = pdf;
    } else if (provider === Providers.BEDROCK) {
      validation = await validateBedrockDocument(size, mimeType, buffer, fileSizeLimit, model);
    } else if (fileSizeLimit && size > fileSizeLimit) {
      throw new DocumentValidationError(
        `File size (~${(size / 1024 / 1024).toFixed(1)}MB) exceeds the configured limit for ${provider}`,
      );
    }
    if (validation?.isValid === false) {
      throw new DocumentValidationError(
        `${isPdf ? 'PDF' : 'Document'} validation failed: ${validation.error}`,
      );
    }
  }
  return pages;
}

/**
 * Formats a base64-encoded document into the appropriate provider-specific block.
 * Returns `null` when the provider has no matching handler.
 *
 * `optedIn` is true when the endpoint's own `supportedMimeTypes` lists the type, rather
 * than the built-in list it inherits.
 */
function formatDocumentBlock(
  provider: Providers,
  mimeType: string,
  content: string,
  filename: string | undefined,
  useResponsesApi: boolean | undefined,
  model?: string,
  optedIn = false,
  isGenerated = false,
): DocumentBlock | null {
  if (provider === Providers.ANTHROPIC) {
    const source = getAnthropicDocumentSource(mimeType, content);
    if (!source) {
      return null;
    }

    const document: AnthropicDocumentBlock = {
      type: 'document',
      source,
      citations: { enabled: true },
    };

    if (filename) {
      document.context = `File: "${filename}"`;
    }

    return document;
  }

  const resolvedFilename = filename ?? 'document';

  if (!optedIn && sendsAsTextWithoutOptIn(provider, mimeType, useResponsesApi, model)) {
    return formatTextDocument(content, resolvedFilename);
  }

  if (isGoogleProvider(provider)) {
    return {
      type: 'media',
      mimeType,
      data: content,
    };
  }

  /* A gateway translates an OpenAI `file` part into a base64 document with the file's own
   * media type, which Claude rejects for anything but PDF. Send textual files as text. */
  if (
    !useResponsesApi &&
    isAnthropicTextDocumentType(mimeType) &&
    usesAnthropicDocumentCapabilities(provider, model)
  ) {
    return formatTextDocument(content, resolvedFilename);
  }

  if (useResponsesApi) {
    return {
      type: 'input_file',
      filename: resolvedFilename,
      file_data: `data:${mimeType};base64,${content}`,
    };
  }

  if (isOpenAILikeProvider(provider) && provider !== Providers.AZURE) {
    if (isGenerated && normalizeMimeType(mimeType) !== 'application/pdf') {
      return isNativelyReadableText(mimeType)
        ? formatTextDocument(content, resolvedFilename)
        : null;
    }
    return {
      type: 'file',
      file: {
        filename: resolvedFilename,
        file_data: `data:${mimeType};base64,${content}`,
      },
    };
  }

  return null;
}

/**
 * Filters out files the provider's document path cannot send to the model.
 * Claude rejects non-PDF binary documents with a 400 that recurs on every retry,
 * including when it is reached through an OpenAI-compatible gateway. Gemini rejects
 * inline Office documents the same way, so for Gemini a type other than PDF or text
 * goes only when the endpoint lists it. OpenAI Chat Completions accepts only PDF as
 * `file.file_data`, so generated non-PDF binaries (code outputs, tool artifacts) are
 * also skipped there while Responses API keeps its existing behavior. Unsupported types
 * are skipped instead of bricking the conversation, and returned so the caller can report them.
 */
function filterProviderDocumentFiles(
  provider: Providers,
  files: DocumentInputFile[],
  model: string | undefined,
  isOptedIn: (mimeType: string) => boolean,
  useResponsesApi?: boolean | null,
): { processable: DocumentInputFile[]; skipped: DocumentInputFile[] } {
  const isChatCompletions = isOpenAIChatCompletions(provider, useResponsesApi, model);
  let label: string;
  let isSupported: (file: DocumentInputFile) => boolean;
  if (provider === Providers.BEDROCK) {
    label = 'Bedrock';
    isSupported = (file) => isBedrockDocumentType(file.type);
  } else if (usesAnthropicDocumentCapabilities(provider, model)) {
    label = 'Claude';
    isSupported = (file) => isAnthropicDocumentType(file.type);
  } else if (usesGeminiDocumentCapabilities(provider, model)) {
    label = 'Gemini';
    isSupported = (file) =>
      (file.type === 'application/pdf' ||
        isNativelyReadableText(file.type ?? '') ||
        isOptedIn(file.type ?? '')) &&
      !(isChatCompletions && isUnsupportedGeneratedChatCompletionsDocument(file));
  } else if (isChatCompletions) {
    label = 'OpenAI Chat Completions';
    isSupported = (file) => !isUnsupportedGeneratedChatCompletionsDocument(file);
  } else {
    return { processable: files, skipped: [] };
  }

  const processable: DocumentInputFile[] = [];
  const skipped: DocumentInputFile[] = [];
  for (const file of files) {
    if (isSupported(file)) {
      processable.push(file);
    } else {
      skipped.push(file);
    }
  }

  if (skipped.length) {
    console.warn(
      `Skipping attachment(s) unsupported by ${label} document input: ${skipped
        .map((file) => `"${file.filename}" (${file.type})`)
        .join(', ')}`,
    );
  }

  return { processable, skipped };
}

const toOmittedAttachment = (
  file: Pick<IMongoFile, 'file_id' | 'filename' | 'type'>,
  reason: AttachmentOmissionReason,
): OmittedAttachment => ({
  ...(file.file_id && { file_id: file.file_id }),
  filename: file.filename ?? 'document',
  type: file.type ?? '',
  reason,
});

/**
 * Decoded file text already sent per request. `fileContextCharLimit` then spans every
 * encoder call of one request: the current turn, history replay and child runs.
 */
const decodedTextCharsByRequest = new WeakMap<object, number>();

/**
 * Bounds decoded file text with the limits that govern extracted file text:
 * `fileTokenLimit` per file and `fileContextCharLimit` across the request.
 * Returns `null` when the request's character budget is already spent.
 */
async function limitDecodedText(req: TextCaller, text: string): Promise<string | null> {
  const fileConfig = mergeFileConfig(req.config?.fileConfig);
  const charLimit = fileConfig.fileContextCharLimit;
  const used = decodedTextCharsByRequest.get(req) ?? 0;
  let limited = text;
  if (charLimit) {
    const remaining = charLimit - used;
    if (remaining <= 0) {
      return null;
    }
    /* Cut to the character budget first, so the token count never runs on the whole file. */
    limited = limited.slice(0, remaining);
  }
  const tokenLimit = req.body?.fileTokenLimit ?? fileConfig.fileTokenLimit;
  if (tokenLimit) {
    ({ text: limited } = await processTextWithTokenLimit({
      text: limited,
      tokenLimit,
      tokenCountFn: countTokens,
    }));
  }
  decodedTextCharsByRequest.set(req, used + limited.length);
  return limited;
}

/**
 * Applies {@link limitDecodedText} to a block that carries decoded file text: the text
 * part fallback, and the plain-text source of a native Anthropic document. Other blocks
 * pass through. Returns `null` when no budget is left for the text.
 */
async function limitTextBlock(
  req: TextCaller,
  block: DocumentBlock,
): Promise<DocumentBlock | null> {
  if (block.type === 'text') {
    const text = await limitDecodedText(req, block.text);
    return text == null ? null : { ...block, text };
  }
  if (block.type === 'document' && 'source' in block && block.source.type === 'text') {
    const data = await limitDecodedText(req, block.source.data);
    return data == null ? null : { ...block, source: { ...block.source, data } };
  }
  return block;
}

function getBase64DecodedByteCount(content: string): number {
  let paddingChars = 0;

  if (content.endsWith('==')) {
    paddingChars = 2;
  } else if (content.endsWith('=')) {
    paddingChars = 1;
  }

  return Math.floor((content.length * 3) / 4) - paddingChars;
}

/**
 * Encodes and formats document files for various providers.
 *
 * Callers are responsible for pre-filtering `files` to types the endpoint accepts
 * (e.g., via `supportedMimeTypes` in `processAttachments`). This function processes
 * every file it receives and dispatches to the appropriate provider format:
 * - **Bedrock**: Only encodes types in `bedrockDocumentFormats`; all others are skipped.
 * - **Anthropic**: Only encodes PDFs (base64 source) and textual types (plain-text source);
 *   all others are skipped.
 * - **Google/Vertex**: Encodes PDFs and textual types; all others are skipped. The native
 *   API's limits do not change with the upload allowlist, so `supportedMimeTypes` widens
 *   only Gemini behind a gateway.
 * - **PDF**: Validated via `validatePdf` before encoding.
 * - **Generic types**: Encoded with a provider-specific size check. Textual types a
 *   provider can reject as a file part go as a text part unless the endpoint lists them.
 * - **Shared history**: When `recipients` need another block than the primary agent's own,
 *   every document becomes a block each of them can read (`formatSharedDocumentBlock`).
 * - **Recipients' limits**: Each document also passes the checks of every recipient whose
 *   limits differ from the primary agent's (`getReaderChecks`).
 * - **Decoded text**: Bounded by `fileTokenLimit` per file and `fileContextCharLimit`
 *   across the request.
 *
 * Skipped uploads are returned in `omitted`, so the caller can reject or report them. A
 * generated file of a type the model cannot read is skipped without a report.
 */
export async function encodeAndFormatDocuments(
  req: TextCaller,
  files: DocumentInputFile[],
  params: {
    provider: Providers;
    endpoint?: string;
    useResponsesApi?: boolean;
    model?: string;
    /** The other agents that read the same history: chain, handoff and added conversation. */
    recipients?: Iterable<DocumentRecipient>;
    onMissingFile?: MissingAttachmentHandler;
    /** Request-owned content bypasses storage only for the exact file objects supplied by the caller. */
    inlineContent?: ReadonlyMap<DocumentInputFile, string>;
    /** Remote callers need a request error when any recipient cannot receive a submitted document. */
    requireAll?: boolean;
    signal?: AbortSignal;
  },
  getStrategyFunctions: (source: string) => StrategyFunctions,
): Promise<DocumentResult> {
  const { provider, endpoint, useResponsesApi, model, recipients, onMissingFile } = params;
  if (!files?.length) {
    return { documents: [], files: [] };
  }

  const pdfPageCount = req.config?.fileConfig?.pdfPageCount;
  const encodingMethods: Record<string, StrategyFunctions> = {};
  const result: DocumentResult = { documents: [], files: [] };

  const isBedrock = provider === Providers.BEDROCK;
  const isDocSupported = supportsDocumentInput(provider, useResponsesApi);

  if (!isDocSupported && !isBedrock) {
    return result;
  }

  /* An admin's allowlist can widen what a gateway forwards, but not what the native
   * Google/Vertex API accepts. */
  const isOptedIn = (mimeType: string) =>
    !isGoogleProvider(provider) &&
    isConfiguredProviderMediaType(req, { provider, endpoint }, mimeType);
  const readers = Array.from(recipients ?? []);
  const formats = getReaderFormats(getDocumentFormat(provider, useResponsesApi, model), readers);
  /** Agents on another provider or API read the history too, so no one agent's block serves all. */
  const shared = formats.size > 1;
  const formatBlock = (
    mimeType: string,
    content: string,
    filename?: string,
    isGenerated = false,
  ) =>
    shared
      ? formatSharedDocumentBlock(mimeType, content, filename, isGenerated)
      : formatDocumentBlock(
          provider,
          mimeType,
          content,
          filename,
          useResponsesApi,
          model,
          isOptedIn(mimeType),
          isGenerated,
        );
  const { processable, skipped } = filterProviderDocumentFiles(
    provider,
    files,
    model,
    isOptedIn,
    useResponsesApi,
  );
  /* The user did not attach a generated file, so one the model cannot read is left out without
   * failing the turn. */
  const unreadable = skipped.filter((file) => !isGeneratedFile(file));
  if (unreadable.length) {
    result.omitted = unreadable.map((file) => toOmittedAttachment(file, 'unsupported_type'));
  }
  const processableFiles = filterSharedDocumentFiles(processable, formats);

  if (
    params.requireAll &&
    readers.some(
      (reader) =>
        reader.provider &&
        filterProviderDocumentFiles(
          reader.provider as Providers,
          processableFiles,
          reader.model_parameters?.model ?? reader.model ?? undefined,
          (mimeType) =>
            isConfiguredProviderMediaType(
              req,
              { provider: reader.provider as Providers, endpoint: reader.endpoint ?? undefined },
              mimeType,
            ),
          reader.model_parameters?.useResponsesApi === true,
        ).processable.length !== processableFiles.length,
    )
  )
    throw new DocumentValidationError('A recipient cannot read one of the documents.');

  if (!processableFiles.length) {
    return result;
  }

  const configuredFileSizeLimit = getConfiguredFileSizeLimit(req, { provider, endpoint });
  const vertex = usesVertexAI(req.config?.endpoints?.[EModelEndpoint.anthropic]?.vertexConfig);
  const readerChecks = getReaderChecks(
    req,
    { provider, endpoint, model, fileSizeLimit: configuredFileSizeLimit },
    readers,
  );
  /**
   * Bedrock's limit per document, the smallest among the Bedrock agents that read it, known before
   * anything is read. Other providers read unbounded.
   */
  const bedrockChecks = [
    ...(isBedrock ? [{ provider, model, fileSizeLimit: configuredFileSizeLimit }] : []),
    ...readerChecks.filter((check) => check.provider === Providers.BEDROCK),
  ];
  const readLimits = processableFiles.map((file) =>
    bedrockChecks.length > 0
      ? Math.min(
          ...bedrockChecks.map((check) =>
            getBedrockDocumentLimit(file.type, check.fileSizeLimit, check.model),
          ),
        )
      : undefined,
  );
  /**
   * A file attached this turn is refused from its recorded size, before storage is opened. Replayed
   * history skips this: an object that is gone has to be reported missing and left out, and the
   * bounded read still refuses one that is present.
   */
  for (const [index, file] of onMissingFile ? [] : processableFiles.entries()) {
    const limit = readLimits[index];
    if (limit != null && (file.bytes ?? 0) > limit) {
      throw new AttachmentSizeError(file.file_id, file.filename, limit);
    }
  }

  const results = await Promise.allSettled(
    processableFiles.map((file, index) =>
      runGuardedEncode(file.bytes ?? 0, async () => {
        const content = params.inlineContent?.get(file);
        if (content !== undefined) {
          const { file_id, filename, type, filepath } = file;
          return { file, content, metadata: { file_id, filename, type, filepath } };
        }
        return getFileStream(
          req,
          file,
          encodingMethods,
          getStrategyFunctions,
          configuredRequestBudget(req.config, 'fileFetchMs', params.signal),
          params.requireAll
            ? Math.min(file.bytes, readLimits[index] ?? Infinity)
            : readLimits[index],
        );
      }),
    ),
  );

  for (const [index, settledResult] of results.entries()) {
    if (settledResult.status === 'rejected') {
      if (settledResult.reason instanceof AttachmentSizeError) {
        throw settledResult.reason;
      }
      if (skipMissingAttachment(settledResult.reason, processableFiles[index], onMissingFile)) {
        continue;
      }
      if (params.requireAll) throw settledResult.reason;
      logger.error('Document processing failed:', getSafeErrorMetadata(settledResult.reason));
      continue;
    }

    const processed = settledResult.value;
    if (!processed) continue;

    const { file, content, metadata } = processed;

    if (!content || !file) {
      if (metadata) result.files.push(metadata);
      continue;
    }

    const mimeType = file.type ?? '';

    const strictBuffer =
      params.requireAll && (mimeType === 'application/pdf' || mimeType.startsWith('text/'))
        ? Buffer.from(content, 'base64')
        : undefined;
    let pages: number | undefined;
    if (strictBuffer && mimeType === 'application/pdf') {
      const count = await countPdfPages(strictBuffer, pdfPageCount);
      if (!count) throw new DocumentValidationError('Invalid PDF content.');
      pages = count;
    }
    if (strictBuffer && mimeType.startsWith('text/') && isBinaryBuffer(strictBuffer)) {
      throw new DocumentValidationError('Invalid text document content.');
    }

    if (isBedrock && isBedrockDocumentType(mimeType)) {
      const fileBuffer = strictBuffer ?? Buffer.from(content, 'base64');
      const format = bedrockDocumentFormats[mimeType];

      const validation = await validateBedrockDocument(
        fileBuffer.length,
        mimeType,
        fileBuffer,
        configuredFileSizeLimit,
        model,
      );

      if (!validation.isValid) {
        throw new DocumentValidationError(`Document validation failed: ${validation.error}`);
      }
      const readerPages = await validateForReaders(
        readerChecks,
        mimeType,
        fileBuffer.length,
        fileBuffer,
        pdfPageCount,
        vertex,
      );

      /** Raw bytes would serialize as a number array in traces and checkpoints, and a restored
       *  checkpoint would hold a plain object instead of bytes; base64 stays a string. */
      const block: DocumentBlock = shared
        ? formatSharedDocumentBlock(mimeType, content, file.filename, isGeneratedFile(file))
        : {
            type: 'file',
            source_type: 'base64',
            mime_type: BEDROCK_DOCUMENT_MIME_TYPES[format],
            data: content,
            metadata: { name: getBedrockDocumentName(file.filename) },
          };
      pages ??= readerPages;
      if (pages) Object.assign(block, { [pdfPages]: pages });
      result.documents.push(block);
      result.files.push(metadata);
    } else if (file.type === 'application/pdf' && isDocSupported) {
      const pdfBuffer = strictBuffer ?? Buffer.from(content, 'base64');

      const validation = await validatePdf(
        pdfBuffer,
        pdfBuffer.length,
        provider,
        configuredFileSizeLimit,
        model,
        pdfPageCount,
        { endpoint, vertex },
      );

      if (!validation.isValid) {
        throw new DocumentValidationError(`PDF validation failed: ${validation.error}`);
      }
      const readerPages = await validateForReaders(
        readerChecks,
        mimeType,
        pdfBuffer.length,
        pdfBuffer,
        pdfPageCount,
        vertex,
      );

      const block = formatBlock(mimeType, content, file.filename, isGeneratedFile(file));
      if (block) {
        pages ??= validation.pageCount ?? readerPages;
        if (
          pages &&
          (block.type === 'document' || (block.type === 'file' && 'source_type' in block))
        ) {
          Object.assign(block, { [pdfPages]: pages });
        }
        result.documents.push(block);
        result.files.push(metadata);
      }
    } else if (isDocSupported && !isBedrock) {
      const decodedByteCount = getBase64DecodedByteCount(content);
      if (configuredFileSizeLimit && decodedByteCount > configuredFileSizeLimit) {
        throw new DocumentValidationError(
          `File size (~${(decodedByteCount / 1024 / 1024).toFixed(1)}MB) exceeds the configured limit for ${provider}`,
        );
      }
      await validateForReaders(readerChecks, mimeType, decodedByteCount);

      const formatted = formatBlock(mimeType, content, file.filename, isGeneratedFile(file));
      if (!formatted) {
        continue;
      }
      const block = await limitTextBlock(req, formatted);
      if (block) {
        result.documents.push(block);
        result.files.push(metadata);
      } else {
        (result.omitted ??= []).push(toOmittedAttachment(file, 'text_limit'));
      }
    }
  }

  return result;
}
