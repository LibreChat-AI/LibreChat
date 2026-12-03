import { Constants } from 'librechat-data-provider';
import { PlaygroundHistoryBusy } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { PromptCacheConfig } from '~/agents/promptCache';
import { isStableContextEnabled } from '~/agents/promptCache';
import { getSafeErrorMetadata } from '../utils/errors';

/**
 * Fields the history read selects beyond the default projection. `trigger` is read so a model
 * is given, on every turn, what the event that started a subscription's turn was about
 * (`appendEvent`); nothing else of it reaches a model.
 */
const HISTORY_SELECT = '+privateTextTokens +trigger';

/**
 * Share of a conversation's rows a branch-only read must skip to be worth issuing. The narrowed
 * query sends every branch id to the database, so a long conversation with one regenerated answer
 * would send thousands of ids to skip a single row: measured locally, that read is no faster than
 * the whole-conversation one until about a tenth of the rows are off the branch.
 */
const MIN_SKIPPED_SHARE = 0.1;

/** The turn context's fields: a user message's announced changes, a summary message's anchor. */
const TURN_CONTEXT_SELECT = ' +contextUpdates +contextAnchor';

/** One message reduced to the fields the branch walks read. */
export interface BranchLinkRow {
  messageId: string;
  parentMessageId?: string | null;
  isCreatedByUser?: boolean;
  reasoningOverride?: unknown;
}

/**
 * The link rows a request read for `user` and `conversationId`, with the head of the branch the
 * turn extends. They ride on the request so the same turn's history read can fetch that branch
 * alone instead of reading the conversation a second time in full.
 */
export interface BranchLinks {
  user: string;
  conversationId: string;
  parentMessageId: string;
  rows: readonly BranchLinkRow[];
}

/** The part of a request the history read consumes. */
export interface BranchLinksCarrier {
  config?: { interfaceConfig?: { playground?: boolean } } & PromptCacheConfig;
  user?: { id?: string };
  branchLinks?: BranchLinks;
}

export function requestHistoryOptions(
  request?: Pick<BranchLinksCarrier, 'config'> | null,
): { enabled: boolean } | undefined {
  const enabled = request?.config?.interfaceConfig?.playground;
  return enabled == null ? undefined : { enabled };
}

export function historyOwner(
  request?: { user?: { id?: string } } | null,
  fallback?: string | null,
): string | null | undefined {
  return request?.user?.id ?? fallback;
}

export interface HistoryFilter {
  conversationId: string;
  user?: string | null;
  messageId?: { $in: string[] };
}

type StoredContextEntry = { key: string; value: string | null };

type StoredRow = {
  messageId?: string;
  id?: string;
  isCreatedByUser?: boolean;
  createdAt?: Date | string | null;
  contextUpdates?: readonly StoredContextEntry[] | null;
};

export interface ReusedUserMessage {
  id: string;
  createdAt?: Date | string;
  /** The changes the turn context announced with the stored message. */
  contextUpdates?: readonly StoredContextEntry[];
}

/** Reuse the index needed by the history walk rather than searching the rows again. */
export function indexHistoryRows<T extends StoredRow>(
  rows: readonly T[],
  reused?: ReusedUserMessage,
): Map<string | undefined, T> {
  const byId = new Map<string | undefined, T>();
  for (const row of rows) {
    const id = row.messageId ?? row.id;
    if (!byId.has(id)) {
      byId.set(id, row);
    }
  }
  if (reused != null) {
    restoreCreatedAt(reused, byId.get(reused.id));
  }
  return byId;
}

function restoreCreatedAt(reused: ReusedUserMessage, row: StoredRow | undefined): void {
  if (row?.isCreatedByUser !== true) {
    return;
  }
  const createdAt = row.createdAt;
  if (createdAt != null && Number.isFinite(new Date(createdAt).getTime())) {
    reused.createdAt = createdAt;
  }
  if (row.contextUpdates != null) {
    reused.contextUpdates = row.contextUpdates;
  }
}

/**
 * The rows on the branch that ends at `head`, newest first. This is the parent walk the history
 * builder makes, run to the branch root: it never stops at a checkpoint summary. It ends at a
 * missing parent, at the root sentinel, or when a row repeats.
 */
export function walkBranch(rows: readonly BranchLinkRow[], head: string): BranchLinkRow[] {
  const byId = new Map<string, BranchLinkRow>();
  for (const row of rows) {
    if (!byId.has(row.messageId)) {
      byId.set(row.messageId, row);
    }
  }
  const branch: BranchLinkRow[] = [];
  const visited = new Set<string>();
  let id: string | null | undefined = head;
  while (id != null && id !== Constants.NO_PARENT && !visited.has(id)) {
    visited.add(id);
    const row = byId.get(id);
    if (row == null) {
      break;
    }
    branch.push(row);
    id = row.parentMessageId;
  }
  return branch;
}

/**
 * The ids to fetch when the links describe this read and enough of the conversation is on other
 * branches. `undefined` means read the conversation in full: the links are for another read, the
 * head is not among them (it was saved after they were read), or the branch is all or nearly all
 * of the rows, so narrowing gains nothing.
 */
function selectBranchIds(
  links: BranchLinks | undefined,
  user: string | null | undefined,
  conversationId: string,
  parentMessageId: string | null | undefined,
): string[] | undefined {
  if (
    links == null ||
    parentMessageId == null ||
    links.user !== user ||
    links.conversationId !== conversationId ||
    links.parentMessageId !== parentMessageId
  ) {
    return undefined;
  }
  const branch = walkBranch(links.rows, parentMessageId);
  const skipped = links.rows.length - branch.length;
  if (branch.length === 0 || skipped < links.rows.length * MIN_SKIPPED_SHARE) {
    return undefined;
  }
  return branch.map((row) => row.messageId);
}

/**
 * Reads the rows a turn's history walk starts from. When the request middleware already read this
 * conversation's link rows for the same head, a conversation with enough rows on other branches
 * fetches only the active branch; every other case is the whole-conversation read it always was. The fetch runs to
 * the branch root so the retained-answer scan, which reads past a checkpoint summary, still finds
 * every row it walks.
 *
 * The stash is consumed here, matched or not, so a long-lived streaming request does not keep it.
 */
export async function loadHistoryRows<T extends StoredRow>({
  getMessages,
  user: fallback,
  conversationId,
  parentMessageId,
  request,
  reusedUserMessage,
}: {
  getMessages: (
    filter: HistoryFilter,
    select: string,
    options?: { enabled: boolean },
  ) => Promise<T[] | null | undefined>;
  user?: string | null;
  conversationId: string;
  parentMessageId?: string | null;
  request?: BranchLinksCarrier | null;
  reusedUserMessage?: ReusedUserMessage;
}): Promise<T[]> {
  const user = fallback ?? request?.user?.id;
  const links = request?.branchLinks;
  if (request != null) {
    delete request.branchLinks;
  }
  if (parentMessageId === Constants.NO_PARENT) {
    if (reusedUserMessage != null && user) {
      const rows = await getMessages(
        { conversationId, user, messageId: { $in: [reusedUserMessage.id] } },
        isStableContextEnabled(request?.config)
          ? 'messageId isCreatedByUser createdAt contextUpdates'
          : 'messageId isCreatedByUser createdAt',
      );
      restoreCreatedAt(reusedUserMessage, rows?.[0]);
    }
    return [];
  }
  const ids = selectBranchIds(links, user, conversationId, parentMessageId);
  if (ids != null && reusedUserMessage != null) {
    ids.push(reusedUserMessage.id);
  }
  const filter: HistoryFilter =
    ids == null ? { conversationId, user } : { conversationId, user, messageId: { $in: ids } };
  const options = requestHistoryOptions(request);
  const select = isStableContextEnabled(request?.config)
    ? HISTORY_SELECT + TURN_CONTEXT_SELECT
    : HISTORY_SELECT;
  const rows = options
    ? await getMessages(filter, select, options)
    : await getMessages(filter, select);
  return rows ?? [];
}

export function sendHistoryReadError(
  res: Response,
  error: unknown,
  logger: { error: (message: string, metadata: ReturnType<typeof getSafeErrorMetadata>) => void },
  operation = 'Error fetching messages',
): Response {
  if (error instanceof PlaygroundHistoryBusy) {
    return res.status(409).json({ code: 'conversation_busy' });
  }
  logger.error(operation, getSafeErrorMetadata(error));
  return res.status(500).json({ error: 'Internal server error' });
}
