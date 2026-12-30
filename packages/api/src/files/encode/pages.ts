import { Providers } from '@librechat/agents';
import { ErrorTypes } from 'librechat-data-provider';
import type { DocumentRecipient, PayloadContentPart } from './document';
import type { PdfImageLimitFile } from '~/files/validation';
import {
  CONTENT_TRAVERSAL_MAX_DEPTH,
  CONTENT_TRAVERSAL_MAX_NODES,
  ContentTraversalLimitError,
} from '~/protection/adapters/nested';
import { getAnthropicPdfPageLimit, pdfImageLimit, pdfPages } from '~/files/validation';
import { someReachableAgent } from '~/agents/traversal';

/** A part of a formatted message that may carry a PDF's page count. */
export interface PagedContentPart extends PayloadContentPart {
  [pdfPages]?: number;
  [pdfImageLimit]?: PdfImageLimitFile;
  metadata?: { name?: string; filename?: string };
  media?: PagedContentPart[];
  /** The note that stands in for a PDF left out. */
  text?: string;
  /** Where a native Anthropic document carries its file name: `File: "name"`. */
  context?: string;
}

const CONTEXT_NAME = /^File: "([\s\S]*)"$/;

/**
 * The newest message's own PDFs hold more pages than one request may carry, so no earlier
 * document can make room. Its message is the typed payload the client maps to localized copy.
 */
export class DocumentPageLimitError extends Error {
  constructor(
    readonly pages: number,
    readonly limit: number,
  ) {
    super(JSON.stringify({ type: ErrorTypes.DOCUMENT_PAGE_LIMIT, pages, limit }));
    this.name = 'DocumentPageLimitError';
  }
}

/**
 * The most PDF pages one request may carry for these agents: the lowest limit among the agents
 * that may read the documents, subagents included. Claude through the Anthropic endpoint (Vertex
 * AI included, whose agents keep the Anthropic provider) has one; Bedrock limits each document's
 * size instead, and other providers set none. Undefined when no agent has a limit.
 */
export function documentPageLimit(recipients: Iterable<DocumentRecipient>): number | undefined {
  let limit: number | undefined;
  someReachableAgent(recipients, ({ provider, model, model_parameters }) => {
    if (provider === Providers.ANTHROPIC) {
      const own = getAnthropicPdfPageLimit(model_parameters?.model ?? model ?? undefined);
      limit = limit == null ? own : Math.min(limit, own);
    }
    return false;
  });
  return limit;
}

function documentName(part: PagedContentPart): string {
  return (
    part.metadata?.filename ??
    part.metadata?.name ??
    part.document?.name ??
    (part.context != null ? CONTEXT_NAME.exec(part.context)?.[1] : undefined) ??
    'document'
  );
}

interface Budget {
  /** Pages still free in this request. */
  pages: number;
  /** Parts still to read before the walk stops, as in every walk over formatted content. */
  nodes: number;
}

/**
 * The parts with each PDF that no longer fits replaced by a note that names it; the same array
 * when every PDF fits. Parts are read last to first, so the latest of a message's PDFs are kept.
 */
function fitParts(parts: PagedContentPart[], budget: Budget, depth = 0): PagedContentPart[] {
  if (depth > CONTENT_TRAVERSAL_MAX_DEPTH || parts.length > budget.nodes) {
    throw new ContentTraversalLimitError();
  }
  budget.nodes -= parts.length;
  let fitted: PagedContentPart[] | undefined;
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i];
    let next = part;
    const pages = part?.[pdfPages];
    if (pages != null) {
      if (pages <= budget.pages) {
        budget.pages -= pages;
      } else {
        next = { type: 'text', text: `[File: "${documentName(part)}" left out of this request]` };
      }
    } else if (Array.isArray(part?.media)) {
      const media = fitParts(part.media, budget, depth + 1);
      next = media === part.media ? part : { ...part, media };
    }
    if (next !== part) {
      fitted ??= [...parts];
      fitted[i] = next;
    }
  }
  return fitted ?? parts;
}

function pagesOf(parts: PagedContentPart[], budget: { nodes: number }, depth = 0): number {
  if (depth > CONTENT_TRAVERSAL_MAX_DEPTH || parts.length > budget.nodes) {
    throw new ContentTraversalLimitError();
  }
  budget.nodes -= parts.length;
  let total = 0;
  for (const part of parts) {
    const pages = part?.[pdfPages];
    if (pages != null) total += pages;
    else if (Array.isArray(part?.media)) total += pagesOf(part.media, budget, depth + 1);
  }
  return total;
}

/**
 * Keeps a request within the PDF pages its providers accept. Every turn resends the documents of
 * earlier turns, so a conversation could otherwise pass the limit and fail on every later turn.
 * PDFs are kept newest first; an earlier one that no longer fits becomes a note that names it, so
 * the model knows it was there. When the newest message's own PDFs pass the limit, nothing can
 * make room and the turn fails with {@link DocumentPageLimitError}. A message whose documents
 * change gets a new content array.
 */
export function limitDocumentPages(
  messages: Array<{ content?: string | PagedContentPart[] | null }>,
  limit: number | undefined,
): void {
  if (limit == null) return;
  const newest = messages[messages.length - 1]?.content;
  if (Array.isArray(newest)) {
    const pages = pagesOf(newest, { nodes: CONTENT_TRAVERSAL_MAX_NODES - 1 });
    if (pages > limit) throw new DocumentPageLimitError(pages, limit);
  }
  const budget = { pages: limit, nodes: 0 };
  for (let m = messages.length - 1; m >= 0; m--) {
    const message = messages[m];
    if (message == null) throw new ContentTraversalLimitError();
    if (!Array.isArray(message.content)) continue;
    budget.nodes = CONTENT_TRAVERSAL_MAX_NODES - 1;
    const content = fitParts(message.content, budget);
    if (content !== message.content) message.content = content;
  }
}

/**
 * Fits a chat request to the PDF pages its agents' providers accept; see
 * {@link limitDocumentPages}.
 */
export function limitRequestPages(
  messages: Array<{ content?: string | PagedContentPart[] | null }>,
  recipients: Iterable<DocumentRecipient>,
): void {
  limitDocumentPages(messages, documentPageLimit(recipients));
}

export interface PdfImageLimitNote {
  pdfImageLimit: PdfImageLimitFile[];
}

export interface BranchMetadataMessage {
  messageId?: string;
  isCreatedByUser?: boolean;
  metadata?: { pdfImageLimit?: unknown } | null;
}

const pdfLimitKey = (entry: PdfImageLimitFile): string =>
  entry.file_id ? `id:${entry.file_id}` : `name:${entry.filename}`;

function notedPdfKeys(
  branchMessages?: readonly BranchMetadataMessage[],
  replacingMessageId?: string,
): Set<string> {
  const noted = new Set<string>();
  for (const msg of branchMessages ?? []) {
    if (
      msg?.isCreatedByUser !== false ||
      (replacingMessageId && msg.messageId === replacingMessageId)
    )
      continue;
    const list = msg.metadata?.pdfImageLimit;
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === 'string' && item) noted.add(`name:${item}`);
      else if (item && typeof item === 'object') {
        const { file_id, filename } = item as { file_id?: unknown; filename?: unknown };
        if (typeof file_id === 'string' && file_id) noted.add(`id:${file_id}`);
        else if (typeof filename === 'string' && filename) noted.add(`name:${filename}`);
      }
    }
  }
  return noted;
}

function collectMarkedPdfs(
  parts: readonly PagedContentPart[],
  noted: Set<string>,
  entries: PdfImageLimitFile[],
  budget: { nodes: number },
  depth = 0,
): void {
  if (depth > CONTENT_TRAVERSAL_MAX_DEPTH || parts.length > budget.nodes) return;
  budget.nodes -= parts.length;
  for (const part of parts) {
    const marked = part?.[pdfImageLimit];
    if (marked?.filename) {
      const key = pdfLimitKey(marked);
      if (!noted.has(key)) {
        noted.add(key);
        entries.push(
          marked.file_id
            ? { file_id: marked.file_id, filename: marked.filename }
            : { filename: marked.filename },
        );
      }
    } else if (Array.isArray(part?.media)) {
      collectMarkedPdfs(part.media, noted, entries, budget, depth + 1);
    }
  }
}

/**
 * Collects PDFs in `messages` whose page images direct OpenAI drops past page 150, skipping any
 * file already noted on an earlier assistant answer in the branch. Call after {@link limitRequestPages}.
 */
export function collectPdfImageLimitNote(
  messages: ReadonlyArray<{ content?: string | readonly PagedContentPart[] | null }>,
  branchMessages?: readonly BranchMetadataMessage[],
  options?: { replacingMessageId?: string; existing?: PdfImageLimitNote },
): PdfImageLimitNote | undefined {
  const noted = notedPdfKeys(branchMessages, options?.replacingMessageId);
  const entries: PdfImageLimitFile[] = [];
  for (const entry of options?.existing?.pdfImageLimit ?? []) {
    noted.add(pdfLimitKey(entry));
    entries.push(entry);
  }
  for (const message of messages) {
    if (!Array.isArray(message?.content)) continue;
    collectMarkedPdfs(message.content, noted, entries, { nodes: CONTENT_TRAVERSAL_MAX_NODES - 1 });
  }
  return entries.length > 0 ? { pdfImageLimit: entries } : undefined;
}

export interface PdfImageLimitClient {
  branchRows?: readonly BranchMetadataMessage[];
  responseMessageId?: string;
  pdfImageLimitMetadata?: PdfImageLimitNote;
}

type JobMetadataUpdater = {
  updateMetadata(
    streamId: string,
    updates: PdfImageLimitNote,
    createdAt?: number,
  ): Promise<unknown>;
};

/** Merges over-limit OpenAI PDFs from live-steered media onto the active reply client. */
export function recordPdfImageLimitNote(
  client: PdfImageLimitClient,
  media?: readonly PagedContentPart[] | null,
): void {
  if (!media?.length) return;
  client.pdfImageLimitMetadata = collectPdfImageLimitNote([{ content: media }], client.branchRows, {
    replacingMessageId: client.responseMessageId,
    existing: client.pdfImageLimitMetadata,
  });
}

/** Persists PDF image-limit metadata onto a paused job so HITL resume keeps the note. */
export async function persistPdfImageLimitMetadata(
  jobManager: JobMetadataUpdater,
  streamId: string,
  metadata?: Partial<PdfImageLimitNote> | null,
  createdAt?: number,
): Promise<void> {
  if (!metadata?.pdfImageLimit?.length) return;
  await jobManager.updateMetadata(streamId, { pdfImageLimit: metadata.pdfImageLimit }, createdAt);
}

/** Restores persisted PDF image-limit metadata onto the rebuilt client on HITL resume. */
export function restorePdfImageLimitMetadata(
  client: Pick<PdfImageLimitClient, 'pdfImageLimitMetadata'>,
  jobMetadata?: Partial<PdfImageLimitNote> | null,
): void {
  if (!jobMetadata?.pdfImageLimit?.length) return;
  client.pdfImageLimitMetadata = { pdfImageLimit: jobMetadata.pdfImageLimit };
}

/**
 * Returns updated message metadata when a resumed turn's PDF image-limit list grew (for example
 * via live steering) before re-pausing, preserving any unrelated metadata keys already on the row.
 */
export async function resolveRePausePdfImageLimitMetadata(
  client: Pick<PdfImageLimitClient, 'pdfImageLimitMetadata'> | null | undefined,
  persisted: readonly PdfImageLimitFile[] | undefined,
  loadMessage: () => Promise<{ metadata?: Record<string, unknown> | null } | null | undefined>,
): Promise<(Record<string, unknown> & PdfImageLimitNote) | undefined> {
  const current = client?.pdfImageLimitMetadata?.pdfImageLimit;
  if (!current?.length) return undefined;
  if (
    persisted?.length === current.length &&
    persisted.every(
      (f, i) => f.file_id === current[i].file_id && f.filename === current[i].filename,
    )
  ) {
    return undefined;
  }
  const existing = await loadMessage();
  return { ...(existing?.metadata ?? {}), pdfImageLimit: current };
}
