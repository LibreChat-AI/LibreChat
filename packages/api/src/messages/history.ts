import { Constants } from 'librechat-data-provider';
import { PlaygroundHistoryBusy } from '@librechat/data-schemas';
import type { IContextEntry } from '@librechat/data-schemas';
import type { TMessage } from 'librechat-data-provider';
import type { Response } from 'express';
import type { ThreadMessage } from '../utils/message';
import { beforeBlockedTurn, blockedSummary } from '../agents/intervention';
import { getSafeErrorMetadata } from '../utils/errors';

/**
 * Fields the history read selects beyond the default projection. `trigger` is read so a model
 * is given, on every turn, what the event that started a subscription's turn was about
 * (`appendEvent`); nothing else of it reaches a model. `providerItems` are the provider output
 * items of the stored tool rounds, replayed to the model as it sent them.
 */
const HISTORY_SELECT = '+privateTextTokens +trigger +providerItems +providerBlock';

/**
 * Share of a conversation's rows a branch-only read must skip to be worth issuing. The narrowed
 * query sends every branch id to the database, so a long conversation with one regenerated answer
 * would send thousands of ids to skip a single row: measured locally, that read is no faster than
 * the whole-conversation one until about a tenth of the rows are off the branch.
 */
const MIN_SKIPPED_SHARE = 0.1;

/** The turn context's fields: a user message's announced changes, a summary message's anchor. */
export const TURN_CONTEXT_SELECT = ' +contextUpdates +contextAnchor';

/** One message reduced to the fields the branch walks read. */
export interface BranchLinkRow extends ThreadMessage {
  isCreatedByUser?: boolean;
  reasoningOverride?: unknown;
}

/** A one-shot hint from reasoning inheritance, never a source of message content. */
export interface HistoryBranch {
  user: string;
  conversationId: string;
  parentMessageId: string;
  revision?: string;
  parents: ReadonlyMap<string, string>;
}

/** The server-owned part of a request the history read consumes. */
export interface HistoryRequest {
  config?: { interfaceConfig?: { playground?: boolean } };
  user?: { id?: string };
  resolvedConversation?: { conversationId?: string; messageHistoryRevision?: string } | null;
  observedHistory?: { revision?: string };
  historyBranch?: HistoryBranch;
}

export function historyRevision(
  request: HistoryRequest,
  conversationId: string,
): string | undefined {
  const conversation = request.resolvedConversation;
  return conversation?.conversationId === conversationId
    ? conversation.messageHistoryRevision
    : undefined;
}

export function requestHistoryOptions(
  request?: Pick<HistoryRequest, 'config'> | null,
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

type StoredRow = {
  parentMessageId?: string | null;
  messageId?: string;
  id?: string;
  isCreatedByUser?: boolean;
  createdAt?: Date | string | null;
  contextUpdates?: readonly IContextEntry[] | null;
  contextAnchor?: readonly IContextEntry[] | null;
};

export interface ReusedUserMessage {
  id: string;
  createdAt?: Date | string;
  /** The changes the turn context announced with the stored message. */
  contextUpdates?: readonly IContextEntry[];
  /** The reset anchor opened on the stored message, if it started a new segment. */
  contextAnchor?: readonly IContextEntry[];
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

type HistoryRow = TMessage & {
  providerBlock?: string | null;
  summary?: string;
  summaryTokenCount?: number;
};

/** Follow the selected branch through omitted rows without putting them in the prompt. */
export function orderHistory({
  messages,
  parentMessageId,
  purpose,
  replay,
  prepareRow,
  mapMethod,
  mapCondition,
  checkpointFor,
  reusedUserMessage,
  omit,
}: {
  messages?: readonly HistoryRow[] | null;
  /** Keep empty links until the next message has been attached to the saved branch tip. */
  purpose?: 'load' | 'prompt';
  /** Edit and Continue resubmit the original tip with its parent. */
  replay?: boolean;
  parentMessageId?: string | null;
  prepareRow?: ((row: TMessage) => TMessage) | null;
  mapMethod?: ((row: TMessage) => TMessage) | null;
  mapCondition?: ((row: TMessage) => boolean) | null;
  checkpointFor?: (row: TMessage) => TMessage | null;
  reusedUserMessage?: ReusedUserMessage;
  omit?: (row: TMessage) => boolean;
}): TMessage[] {
  if (!messages?.length) return [];
  const byId = indexHistoryRows(messages, reusedUserMessage);
  const ordered: TMessage[] = [];
  const visited = new Set<string>();
  const emit = (entry: TMessage, allowCheckpoint: boolean): boolean => {
    if (omit?.(entry)) return false;
    const prepared = prepareRow != null ? prepareRow(entry) : entry;
    const checkpoint = allowCheckpoint ? checkpointFor?.(prepared) : null;
    const resolved = checkpoint ?? prepared;
    ordered.push(
      mapMethod != null && (mapCondition?.(resolved) ?? true) ? mapMethod(resolved) : resolved,
    );
    return checkpoint != null;
  };
  let id = parentMessageId;
  while (id && !visited.has(id)) {
    let row = byId.get(id);
    if (!row) break;
    visited.add(id);
    if (purpose && row.providerBlock && !row.isCreatedByUser) {
      if (replay && id === parentMessageId) {
        row = { ...row };
        delete row.providerBlock;
      } else {
        const { parent, rows } = beforeBlockedTurn(row, byId, visited);
        const kept: HistoryRow[] = [];
        for (const skipped of rows) {
          const summary = blockedSummary(skipped, true);
          if (summary) {
            kept.push({
              ...summary,
              conversationId: summary.conversationId ?? row.conversationId,
              parentMessageId: null,
            });
          }
        }
        // Keep only the branch link and summary points, never reply text, tools or files.
        if (purpose === 'load' && kept[0]?.messageId !== row.messageId) {
          kept.unshift({
            messageId: row.messageId,
            conversationId: row.conversationId,
            parentMessageId: null,
            isCreatedByUser: false,
            text: '',
            providerBlock: 'output',
          });
        }
        let stopped = false;
        for (let i = 0; i < kept.length; i++) {
          const entry: HistoryRow = {
            ...kept[i],
            parentMessageId: kept[i + 1]?.messageId ?? parent ?? null,
          };
          if (emit(entry, true)) {
            stopped = true;
            break;
          }
        }
        if (stopped) break;
        id = parent === Constants.NO_PARENT ? null : parent;
        continue;
      }
    }
    if (emit(row, !(replay && id === parentMessageId))) break;
    id = row.parentMessageId === Constants.NO_PARENT ? null : row.parentMessageId;
  }
  return ordered.reverse();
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
  if (row.contextAnchor != null) {
    reused.contextAnchor = row.contextAnchor;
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

/** Whether the walk reached the first message. A missing ancestor can appear after admission. */
export function isWholeBranch(branch: readonly BranchLinkRow[]): boolean {
  const root = branch[branch.length - 1];
  return (
    root != null && (root.parentMessageId == null || root.parentMessageId === Constants.NO_PARENT)
  );
}

/** Save only complete branches worth narrowing. */
export function prepareHistoryBranch(
  scope: Omit<HistoryBranch, 'parents'>,
  branch: readonly BranchLinkRow[],
  total: number,
): HistoryBranch | undefined {
  if (!isWholeBranch(branch) || total - branch.length < total * MIN_SKIPPED_SHARE) {
    return undefined;
  }
  const parents = new Map<string, string>();
  for (const row of branch) {
    parents.set(row.messageId, row.parentMessageId ?? Constants.NO_PARENT);
  }
  return { ...scope, parents };
}

/** A row read may race admission or a history rewrite; validate without another parent walk. */
function matchesBranch<T extends StoredRow>(
  rows: readonly T[],
  parents: ReadonlyMap<string, string>,
  reused?: ReusedUserMessage,
): boolean {
  let matched = 0;
  for (const row of rows) {
    const id = row.messageId ?? row.id;
    const parent = id == null ? undefined : parents.get(id);
    if (parent == null) {
      if (id != null && id === reused?.id) continue;
      return false;
    }
    if (parent !== (row.parentMessageId ?? Constants.NO_PARENT)) return false;
    matched++;
  }
  return matched === parents.size;
}

/**
 * Load current rows, including ancestors of a checkpoint for the retained-answer scan. The hint
 * only narrows the query; checkpoint selection and message ordering still use the fresh rows.
 * Consume it even when it cannot be used, so streaming requests do not retain the branch.
 */
export async function loadHistoryRows<T extends StoredRow>({
  getMessages,
  user: fallback,
  conversationId,
  parentMessageId,
  request,
  reusedUserMessage,
  turnContext = false,
}: {
  getMessages: (
    filter: HistoryFilter,
    select: string,
    options?: { enabled: boolean },
  ) => Promise<T[] | null | undefined>;
  user?: string | null;
  conversationId: string;
  parentMessageId?: string | null;
  request?: HistoryRequest | null;
  reusedUserMessage?: ReusedUserMessage;
  /** Reads the turn context fields too (`promptCache.stableContext`). */
  turnContext?: boolean;
}): Promise<T[]> {
  const user = fallback ?? request?.user?.id;
  const branch = request?.historyBranch;
  if (request != null) {
    delete request.historyBranch;
  }
  if (parentMessageId === Constants.NO_PARENT) {
    if (reusedUserMessage != null && user) {
      const rows = await getMessages(
        { conversationId, user, messageId: { $in: [reusedUserMessage.id] } },
        turnContext
          ? 'messageId isCreatedByUser createdAt contextUpdates contextAnchor'
          : 'messageId isCreatedByUser createdAt',
      );
      restoreCreatedAt(reusedUserMessage, rows?.[0]);
    }
    return [];
  }
  const options = requestHistoryOptions(request);
  const filter = { conversationId, user };
  const select = turnContext ? HISTORY_SELECT + TURN_CONTEXT_SELECT : HISTORY_SELECT;
  const read = async (query: HistoryFilter): Promise<T[]> =>
    (await (options ? getMessages(query, select, options) : getMessages(query, select))) ?? [];
  if (
    branch != null &&
    request != null &&
    user === branch.user &&
    (request.user?.id == null || request.user.id === user) &&
    conversationId === branch.conversationId &&
    parentMessageId === branch.parentMessageId &&
    historyRevision(request, conversationId) === branch.revision &&
    (request.observedHistory == null || request.observedHistory.revision === branch.revision)
  ) {
    const ids = [...branch.parents.keys()];
    if (reusedUserMessage != null && !branch.parents.has(reusedUserMessage.id)) {
      ids.push(reusedUserMessage.id);
    }
    const rows = await read({ ...filter, messageId: { $in: ids } });
    if (matchesBranch(rows, branch.parents, reusedUserMessage)) return rows;
  }
  return read(filter);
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
