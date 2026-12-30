import { Providers } from '@librechat/agents';
import { logger } from '@librechat/data-schemas';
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

export interface PdfImageLimitJobMetadata {
  pdfImageLimit?: PdfImageLimitFile[];
  pdfImageLimitNoted?: readonly string[];
}

export interface BranchMetadataMessage {
  messageId?: string;
  isCreatedByUser?: boolean;
  metadata?: { pdfImageLimit?: unknown } | null;
}

export interface PdfImageLimitClient {
  branchRows?: readonly BranchMetadataMessage[];
  responseMessageId?: string;
  pdfImageLimitMetadata?: PdfImageLimitNote;
  pdfImageLimitNoted?: readonly string[];
}

type JobMetadataUpdater = {
  updateMetadata(
    streamId: string,
    updates: PdfImageLimitJobMetadata,
    createdAt?: number,
  ): Promise<unknown>;
};

export interface PdfImageLimitJobTarget {
  manager?: JobMetadataUpdater;
  streamId?: string;
  createdAt?: number;
}

type MessageMetadataReader = (filter: {
  messageId: string;
  user: string;
}) => Promise<ReadonlyArray<{ metadata?: unknown }> | null | undefined>;

const pdfLimitKey = (entry: PdfImageLimitFile): string =>
  entry.file_id ? `id:${entry.file_id}` : `name:${entry.filename}`;

function notedPdfKeys(
  branchMessages?: readonly BranchMetadataMessage[],
  replacingMessageId?: string,
  extraKeys?: readonly string[],
): Set<string> {
  const noted = new Set<string>(extraKeys?.filter(Boolean));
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

/** Collects >150-page direct OpenAI PDFs in `messages`, skipping files already noted in the branch. */
export function collectPdfImageLimitNote(
  messages: ReadonlyArray<{ content?: string | readonly PagedContentPart[] | null }>,
  branchMessages?: readonly BranchMetadataMessage[],
  options?: {
    replacingMessageId?: string;
    existing?: PdfImageLimitNote;
    notedKeys?: readonly string[];
  },
): PdfImageLimitNote | undefined {
  const noted = notedPdfKeys(branchMessages, options?.replacingMessageId, options?.notedKeys);
  const entries: PdfImageLimitFile[] = [];
  for (const entry of options?.existing?.pdfImageLimit ?? []) {
    noted.add(pdfLimitKey(entry));
    entries.push(entry);
  }
  for (const message of messages) {
    if (Array.isArray(message?.content))
      collectMarkedPdfs(message.content, noted, entries, {
        nodes: CONTENT_TRAVERSAL_MAX_NODES - 1,
      });
  }
  return entries.length > 0 ? { pdfImageLimit: entries } : undefined;
}

/**
 * Captures branch-noted keys, collects this turn's over-limit OpenAI PDFs after `limitRequestPages`,
 * and best-effort publishes them to the live job so Stop before any HITL pause still preserves them.
 */
export async function initializePdfImageLimitNote(
  client: PdfImageLimitClient,
  messages: ReadonlyArray<{ content?: string | readonly PagedContentPart[] | null }>,
  branchMessages?: readonly BranchMetadataMessage[],
  job?: PdfImageLimitJobTarget,
): Promise<void> {
  const noted = notedPdfKeys(branchMessages, client.responseMessageId);
  client.pdfImageLimitNoted = noted.size > 0 ? [...noted] : undefined;
  client.pdfImageLimitMetadata = collectPdfImageLimitNote(messages, undefined, {
    notedKeys: client.pdfImageLimitNoted,
  });
  if (!job?.manager || !job.streamId) return;
  try {
    await persistPdfImageLimitMetadata(
      job.manager,
      job.streamId,
      {
        pdfImageLimit: client.pdfImageLimitMetadata?.pdfImageLimit,
        pdfImageLimitNoted: client.pdfImageLimitNoted,
      },
      job.createdAt,
    );
  } catch (error) {
    logger.warn('[pdfImageLimit] Failed to publish job metadata', error);
  }
}

/**
 * Merges over-limit OpenAI PDFs from live-steered media onto the active reply client and, when a
 * live job target is supplied and the list grew, publishes the update so Stop preserves it too.
 */
export async function recordPdfImageLimitNote(
  client: PdfImageLimitClient,
  media?: readonly PagedContentPart[] | null,
  job?: PdfImageLimitJobTarget,
): Promise<void> {
  if (!media?.length) return;
  const prevCount = client.pdfImageLimitMetadata?.pdfImageLimit.length ?? 0;
  client.pdfImageLimitMetadata = collectPdfImageLimitNote([{ content: media }], client.branchRows, {
    replacingMessageId: client.responseMessageId,
    existing: client.pdfImageLimitMetadata,
    notedKeys: client.pdfImageLimitNoted,
  });
  const nextCount = client.pdfImageLimitMetadata?.pdfImageLimit.length ?? 0;
  if (!job?.manager || !job.streamId || nextCount <= prevCount) return;
  try {
    await persistPdfImageLimitMetadata(
      job.manager,
      job.streamId,
      client.pdfImageLimitMetadata,
      job.createdAt,
    );
  } catch (error) {
    logger.warn('[pdfImageLimit] Failed to publish steered job metadata', error);
  }
}

/** Persists PDF image-limit notices and branch dedupe keys onto a paused job for HITL resume/stop. */
export async function persistPdfImageLimitMetadata(
  jobManager: JobMetadataUpdater,
  streamId: string,
  metadata?: PdfImageLimitJobMetadata | null,
  createdAt?: number,
): Promise<void> {
  const updates: { pdfImageLimit?: PdfImageLimitFile[]; pdfImageLimitNoted?: string[] } = {};
  if (metadata?.pdfImageLimit?.length) updates.pdfImageLimit = metadata.pdfImageLimit;
  if (metadata?.pdfImageLimitNoted?.length)
    updates.pdfImageLimitNoted = [...metadata.pdfImageLimitNoted];
  if (updates.pdfImageLimit || updates.pdfImageLimitNoted)
    await jobManager.updateMetadata(streamId, updates, createdAt);
}

/** Restores persisted PDF image-limit notices and branch dedupe keys onto a resumed client. */
export function restorePdfImageLimitMetadata(
  client: Pick<PdfImageLimitClient, 'pdfImageLimitMetadata' | 'pdfImageLimitNoted'>,
  jobMetadata?: PdfImageLimitJobMetadata | null,
): void {
  if (jobMetadata?.pdfImageLimit?.length)
    client.pdfImageLimitMetadata = { pdfImageLimit: jobMetadata.pdfImageLimit };
  if (jobMetadata?.pdfImageLimitNoted?.length)
    client.pdfImageLimitNoted = [...jobMetadata.pdfImageLimitNoted];
}

/** Merges newly steered PDF image-limit notices with existing paused message metadata on re-pause. */
export async function resolveRePausePdfImageLimitMetadata({
  client,
  persisted,
  getMessages,
  messageId,
  userId,
}: {
  client: Pick<PdfImageLimitClient, 'pdfImageLimitMetadata'> | null | undefined;
  persisted: readonly PdfImageLimitFile[] | undefined;
  getMessages: MessageMetadataReader;
  messageId: string;
  userId: string;
}): Promise<(Record<string, unknown> & PdfImageLimitNote) | undefined> {
  const current = client?.pdfImageLimitMetadata?.pdfImageLimit;
  if (
    !current?.length ||
    (persisted?.length === current.length &&
      persisted.every(
        (f, i) => f.file_id === current[i].file_id && f.filename === current[i].filename,
      ))
  )
    return undefined;
  const rows = await getMessages({ messageId, user: userId });
  const existing = Array.isArray(rows) ? rows[0] : undefined;
  const base =
    existing?.metadata && typeof existing.metadata === 'object' && !Array.isArray(existing.metadata)
      ? (existing.metadata as Record<string, unknown>)
      : {};
  return { ...base, pdfImageLimit: current };
}
