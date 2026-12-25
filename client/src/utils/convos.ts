import { QueryClient, hashQueryKey } from '@tanstack/react-query';
import {
  Constants,
  LocalStorageKeys,
  QueryKeys,
  UNSEEN_REPLY_WATERMARK,
} from 'librechat-data-provider';
import {
  format,
  isToday,
  subDays,
  getYear,
  parseISO,
  startOfDay,
  startOfYear,
  isWithinInterval,
} from 'date-fns';
import type {
  TConversation,
  TMessage,
  TEndpointsConfig,
  GroupedConversations,
} from 'librechat-data-provider';
import type { InvalidateQueryFilters } from '@tanstack/react-query';
import type { InfiniteData, Query } from '@tanstack/react-query';
import type { ConvoTitleState } from '@librechat/chat';
import { isTemporaryConversation } from './conversation';
import { canWriteAccountStorage } from './localStorage';
import { getSessionPrincipal } from './session';

export function hasRetiredSavedSpec(
  conversation: Pick<TConversation, 'conversationId' | 'spec' | 'endpoint'>,
  endpoints: TEndpointsConfig | undefined,
): boolean {
  return (
    !!conversation.conversationId &&
    conversation.conversationId !== Constants.NEW_CONVO &&
    !!conversation.spec &&
    !!conversation.endpoint &&
    endpoints != null &&
    !endpoints[conversation.endpoint]
  );
}

export function conversationTarget({
  endpoint,
  endpointType,
  model,
  spec,
  agent_id,
}: TConversation) {
  return { endpoint, endpointType, model, spec, agent_id };
}

/**
 * A conversation is unseen when a reply landed after the user last caught up with it.
 *
 * Both timestamps ride in the conversation list payload, so this stays a pure comparison and
 * costs no extra request. Conversations predating the feature have no `lastResponseAt` and are
 * therefore treated as seen, which is what keeps the sidebar quiet after deploy.
 */
export const isConversationUnseen = (
  conversation: Pick<TConversation, 'lastResponseAt' | 'lastSeenAt'> | undefined | null,
): boolean => {
  const lastResponseAt = conversation?.lastResponseAt;
  if (!lastResponseAt) {
    return false;
  }
  const lastSeenAt = conversation?.lastSeenAt;
  if (!lastSeenAt) {
    return true;
  }
  return new Date(lastSeenAt).getTime() < new Date(lastResponseAt).getTime();
};

// Date group helpers
export const dateKeys = {
  today: 'com_ui_date_today',
  yesterday: 'com_ui_date_yesterday',
  previous7Days: 'com_ui_date_previous_7_days',
  previous30Days: 'com_ui_date_previous_30_days',
  january: 'com_ui_date_january',
  february: 'com_ui_date_february',
  march: 'com_ui_date_march',
  april: 'com_ui_date_april',
  may: 'com_ui_date_may',
  june: 'com_ui_date_june',
  july: 'com_ui_date_july',
  august: 'com_ui_date_august',
  september: 'com_ui_date_september',
  october: 'com_ui_date_october',
  november: 'com_ui_date_november',
  december: 'com_ui_date_december',
};

const getGroupName = (date: Date) => {
  const now = new Date(Date.now());
  if (isToday(date)) {
    return dateKeys.today;
  }
  if (isWithinInterval(date, { start: startOfDay(subDays(now, 1)), end: now })) {
    return dateKeys.yesterday;
  }
  if (isWithinInterval(date, { start: subDays(now, 7), end: now })) {
    return dateKeys.previous7Days;
  }
  if (isWithinInterval(date, { start: subDays(now, 30), end: now })) {
    return dateKeys.previous30Days;
  }
  if (isWithinInterval(date, { start: startOfYear(now), end: now })) {
    const month = format(date, 'MMMM').toLowerCase();
    return dateKeys[month];
  }
  return ' ' + getYear(date).toString();
};

const monthOrderMap = new Map([
  ['december', 11],
  ['november', 10],
  ['october', 9],
  ['september', 8],
  ['august', 7],
  ['july', 6],
  ['june', 5],
  ['may', 4],
  ['april', 3],
  ['march', 2],
  ['february', 1],
  ['january', 0],
]);
const dateKeysReverse = Object.fromEntries(Object.entries(dateKeys).map(([k, v]) => [v, k]));
const dateGroupsSet = new Set([
  dateKeys.today,
  dateKeys.yesterday,
  dateKeys.previous7Days,
  dateKeys.previous30Days,
]);

type ConversationDateField = 'updatedAt' | 'createdAt' | 'archivedAt';

export type ConversationGroupOptions = {
  field?: ConversationDateField | 'title';
  direction?: 'asc' | 'desc';
  includePinned?: boolean;
};

const getConversationDate = (
  conversation: TConversation,
  field: ConversationDateField,
  fallbackDate: Date,
) => {
  /* The archive's legacy group — archived before `archivedAt` was recorded — is ordered
     and dated by `createdAt` on the server, so reading `updatedAt` first here would put
     those rows in a bucket the cursor never sorted them into. */
  const fallbackField = field === 'archivedAt' ? conversation.createdAt : conversation.updatedAt;
  const dateValue = conversation[field] ?? fallbackField ?? conversation.createdAt;
  return dateValue ? parseISO(dateValue) : fallbackDate;
};

/** A title's own initial, as a code point: `charAt(0)` on a supplementary-plane letter
 *  returns half a surrogate pair, which renders as a replacement character and collapses
 *  unrelated initials into one heading. Non-letters share a single `#` group. The case is
 *  left as written so each heading matches the order the server paged the titles in. */
const getTitleInitial = (title: string): string => {
  const initial = [...title][0];
  if (initial == null || !/\p{L}/u.test(initial)) {
    return '#';
  }
  return initial;
};

export const groupConversations = (
  conversations: Array<TConversation | null>,
  { field = 'updatedAt', direction = 'desc', includePinned = false }: ConversationGroupOptions = {},
): GroupedConversations => {
  if (!Array.isArray(conversations)) {
    return [];
  }

  const seenConversationIds = new Set<string | null>();
  const groups = new Map<string, TConversation[]>();
  /* Title paging is a keyset over the server's own string order, so re-sorting what arrived
     can only disagree with it: a title that belongs before this page sits behind its cursor
     and arrives later. These groups therefore keep the fetched order, which means a heading
     can repeat — `!draft`, `Apple`, `_scratch` puts two non-letter rows either side of `A` —
     and merging those two into one `#` group would move a row across the cursor boundary. */
  const runs: GroupedConversations = [];
  const now = new Date(Date.now());

  conversations.forEach((conversation) => {
    if (!conversation || (!includePinned && conversation.pinned)) {
      return;
    }
    if (seenConversationIds.has(conversation.conversationId)) {
      return;
    }
    seenConversationIds.add(conversation.conversationId);

    if (field === 'title') {
      const title = typeof conversation.title === 'string' ? conversation.title : '';
      const groupName = getTitleInitial(title);
      const currentRun = runs[runs.length - 1];
      if (currentRun && currentRun[0] === groupName) {
        currentRun[1].push(conversation);
      } else {
        runs.push([groupName, [conversation]]);
      }
      return;
    }

    const groupName = getGroupName(getConversationDate(conversation, field, now));
    const group = groups.get(groupName);
    if (group) {
      group.push(conversation);
    } else {
      groups.set(groupName, [conversation]);
    }
  });

  if (field === 'title') {
    return runs;
  }

  const yearMonthGroups = Array.from(groups.keys())
    .filter((group) => !dateGroupsSet.has(group))
    .sort((a, b) => {
      const getOrder = (group: string) => {
        const month = dateKeysReverse[group];
        if (month) {
          return now.getFullYear() * 12 + (monthOrderMap.get(month) ?? 0);
        }
        return parseInt(group.trim(), 10) * 12;
      };
      const orderA = getOrder(a);
      const orderB = getOrder(b);
      return direction === 'asc' ? orderA - orderB : orderB - orderA;
    });
  const recentGroups = Array.from(dateGroupsSet).filter((group) => groups.has(group));
  const orderedGroupNames =
    direction === 'asc'
      ? [...yearMonthGroups, ...recentGroups.reverse()]
      : [...recentGroups, ...yearMonthGroups];

  orderedGroupNames.forEach((groupName) => {
    groups.get(groupName)!.sort((a, b) => {
      const comparison =
        getConversationDate(b, field, now).getTime() - getConversationDate(a, field, now).getTime();
      return direction === 'asc' ? -comparison : comparison;
    });
  });

  return orderedGroupNames.map((groupName) => [groupName, groups.get(groupName)!]);
};

export type ConversationCursorData = {
  conversations: TConversation[];
  nextCursor?: string | null;
};

function getConversationQueryProjectId(queryKey: readonly unknown[]): string | undefined {
  const params = queryKey[1];
  if (!params || typeof params !== 'object') {
    return undefined;
  }
  return (params as { projectId?: string }).projectId;
}

function conversationMatchesProjectQuery(
  queryKey: readonly unknown[],
  conversation: Pick<TConversation, 'chatProjectId'>,
): boolean {
  const projectId = getConversationQueryProjectId(queryKey);
  if (!projectId) {
    return true;
  }
  if (projectId === 'unassigned') {
    return !conversation.chatProjectId;
  }
  return conversation.chatProjectId === projectId;
}

function getConversationListQueryParams(queryKey: readonly unknown[]): {
  tags?: string[];
  search?: string;
  sortBy?: string;
  sortDirection?: string;
  isArchived?: boolean;
  updatedAfter?: string;
  createdAfter?: string;
  endpoints?: string[];
  hasFiles?: boolean;
  sharedOnly?: boolean;
  pinned?: boolean;
} {
  const params = queryKey[1];
  if (!params || typeof params !== 'object') {
    return {};
  }
  return params as {
    tags?: string[];
    search?: string;
    sortBy?: string;
    sortDirection?: string;
    isArchived?: boolean;
    updatedAfter?: string;
    createdAfter?: string;
    endpoints?: string[];
    hasFiles?: boolean;
    sharedOnly?: boolean;
    pinned?: boolean;
  };
}

/**
 * Newest-first is the only order these writers can reproduce. A title or created-at
 * variant, or an ascending one, orders rows by a key the client cannot place a row
 * against without the server's cursor, so moving a row to the front of those pages —
 * or seeding one there — would invent an order the next page contradicts. Those
 * variants take the field update in place and are refetched instead.
 */
function queryListsNewestFirst(queryKey: readonly unknown[]): boolean {
  const { sortBy, sortDirection } = getConversationListQueryParams(queryKey);
  return (
    (sortBy == null || sortBy === 'updatedAt') &&
    (sortDirection == null || sortDirection === 'desc')
  );
}

/**
 * Every cached conversation list, active and archived alike. A write that visits only
 * one prefix leaves the other rendering the row it just changed: the sidebar lists the
 * archive from the same components, so both are live caches now.
 */
export const CONVERSATION_LIST_KEYS = [
  QueryKeys.allConversations,
  QueryKeys.archivedConversations,
] as const;

function findConversationListQueries(queryClient: QueryClient) {
  return CONVERSATION_LIST_KEYS.flatMap((listKey) =>
    queryClient.getQueryCache().findAll([listKey], { exact: false }),
  );
}

/**
 * Reconciles both list prefixes against the server. For callers that cannot say what
 * changed — a recovered stream, a schedule that moved, a project that took its chats'
 * fields with it — and so cannot write the row themselves.
 */
export function invalidateConversationLists(
  queryClient: QueryClient,
  filters?: Omit<InvalidateQueryFilters, 'queryKey'>,
): Promise<void> {
  return Promise.all(
    [...CONVERSATION_LIST_KEYS, QueryKeys.runningConversation].map((listKey) =>
      queryClient.invalidateQueries({ queryKey: [listKey], ...filters }),
    ),
  ).then(() => undefined);
}

/** Whether a list variant shows archived chats, which its key states and its root implies. */
function queryListsArchived(queryKey: readonly unknown[]): boolean {
  if (queryKey[0] === QueryKeys.archivedConversations) {
    return true;
  }
  return getConversationListQueryParams(queryKey).isArchived === true;
}

/**
 * Whether a row still belongs in a variant at all, by the facets the client can decide:
 * its project, whether it is archived, and the endpoint it ran on. Bookmark and search
 * membership are deliberately excluded: a search cache matches nothing client-side, so
 * judging a row that is already in one by that rule would evict every row it holds. The
 * date cutoffs are left out too: `updatedAt` only moves forward and `createdAt` never
 * moves, so a row that matched them keeps matching.
 */
function conversationBelongsToListQuery(
  queryKey: readonly unknown[],
  conversation: Pick<TConversation, 'chatProjectId' | 'isArchived' | 'endpoint'>,
): boolean {
  if (!conversationMatchesProjectQuery(queryKey, conversation)) {
    return false;
  }
  if (queryListsArchived(queryKey) !== (conversation.isArchived === true)) {
    return false;
  }
  /* A chat switched to another provider leaves an endpoint-filtered list; an endpoint-less
   * row cannot be proven either way and stays until the server says otherwise. */
  const { endpoints } = getConversationListQueryParams(queryKey);
  return (
    !Array.isArray(endpoints) ||
    endpoints.length === 0 ||
    typeof conversation.endpoint !== 'string' ||
    endpoints.includes(conversation.endpoint)
  );
}

/**
 * Whether only the server can say what a variant holds after a write. Three things put it
 * out of the client's reach: an order keyed on something other than last activity, which
 * these writers cannot place a row against; a search, which the server evaluates,
 * since a title edit or a new message can make a row start or stop matching one; and the
 * attachment and sharing facets, whose truth lives in collections the list row does
 * not carry, and the pinned facet, which a pin or unpin flips without moving the row.
 */
function queryNeedsServerReconciliation(queryKey: readonly unknown[]): boolean {
  if (!queryListsNewestFirst(queryKey)) {
    return true;
  }
  const { search, hasFiles, sharedOnly, pinned } = getConversationListQueryParams(queryKey);
  if (typeof search === 'string' && search.trim() !== '') {
    return true;
  }
  return hasFiles === true || sharedOnly === true || pinned === true;
}

/**
 * What a writer may do with a row it wants to add to a variant.
 *
 * `skip` is only for a variant the row provably does not belong to, by the facets the
 * client decides: project, archive state, bookmarks, the endpoint it ran on, and the
 * date cutoffs it carries. Anything left to the server (attachments, sharing) is
 * refetched instead; skipping it silently would leave a mounted list missing a row.
 */
type ListInsertVerdict = 'insert' | 'skip' | 'refetch';

function conversationInsertVerdict(
  queryKey: readonly unknown[],
  conversation: Pick<
    TConversation,
    'chatProjectId' | 'tags' | 'isArchived' | 'endpoint' | 'createdAt' | 'updatedAt'
  >,
): ListInsertVerdict {
  if (!conversationBelongsToListQuery(queryKey, conversation)) {
    return 'skip';
  }
  const { tags, endpoints, updatedAfter, createdAfter } = getConversationListQueryParams(queryKey);
  if (Array.isArray(tags) && tags.length > 0) {
    const conversationTags = conversation.tags;
    if (!Array.isArray(conversationTags) || !tags.some((tag) => conversationTags.includes(tag))) {
      return 'skip';
    }
  }
  if (Array.isArray(endpoints) && endpoints.length > 0) {
    if (typeof conversation.endpoint === 'string') {
      if (!endpoints.includes(conversation.endpoint)) {
        return 'skip';
      }
    } else {
      /* An endpoint-less row cannot be proven either way, and inserting it on a guess
       * would put a chat the server excluded into the filtered list. */
      return 'refetch';
    }
  }
  const dateFacets: Array<[cutoff: string | undefined, at: string | null | undefined]> = [
    [updatedAfter, conversation.updatedAt ?? null],
    [createdAfter, conversation.createdAt ?? null],
  ];
  for (const [cutoff, at] of dateFacets) {
    if (typeof cutoff !== 'string') {
      continue;
    }
    const cutoffMs = Date.parse(cutoff);
    if (Number.isNaN(cutoffMs)) {
      continue;
    }
    if (at == null) {
      return 'refetch';
    }
    if (Date.parse(at) < cutoffMs) {
      return 'skip';
    }
  }
  return queryNeedsServerReconciliation(queryKey) ? 'refetch' : 'insert';
}

/** Dedicated pinned data wins for ids it already has. Pins that only live on
 * the loaded chats pages are appended so a failed refetch of the dedicated
 * query cannot hide a newly pinned row. */
export function collectPinnedConversations(
  dedicated: Array<TConversation | null | undefined> | undefined,
  fromChats: Array<TConversation | null | undefined>,
): TConversation[] {
  const byId = new Map<string, TConversation>();
  for (const conversation of dedicated ?? []) {
    if (conversation?.conversationId && conversation.pinned === true) {
      byId.set(conversation.conversationId, conversation);
    }
  }
  for (const conversation of fromChats) {
    if (
      conversation?.conversationId &&
      conversation.pinned === true &&
      !byId.has(conversation.conversationId)
    ) {
      byId.set(conversation.conversationId, conversation);
    }
  }
  /** The server returns pins newest-first, so a row merged in from the chats cache
   * has to take its place in that order: a chat pinned while the dedicated refetch
   * is failing is the newest pin, and appending it would bury it below the fold. */
  return [...byId.values()].sort((a, b) => pinnedSortTime(b) - pinnedSortTime(a));
}

function pinnedSortTime(conversation: TConversation): number {
  const timestamp = Date.parse(conversation.updatedAt ?? conversation.createdAt ?? '');
  return Number.isNaN(timestamp) ? 0 : timestamp;
}

/**
 * Reads the project id from the current URL's `?projectId` param — the source of
 * truth for a new chat's project scope (the conversation atom can lag behind it).
 */
export function getRouteChatProjectId(): string | null {
  if (typeof window === 'undefined') {
    return null;
  }
  const projectId = new URLSearchParams(window.location.search).get('projectId');
  return projectId != null && /^[a-f\d]{24}$/i.test(projectId) ? projectId : null;
}

// === InfiniteData helpers for cursor-based convo queries ===

export function findConversationInInfinite(
  data: InfiniteData<ConversationCursorData> | undefined,
  conversationId: string,
): TConversation | undefined {
  if (!data) {
    return undefined;
  }
  for (const page of data.pages) {
    const found = page.conversations.find((c) => c.conversationId === conversationId);
    if (found) {
      return found;
    }
  }
  return undefined;
}

export function removeConvoFromInfinitePages(
  data: InfiniteData<ConversationCursorData> | undefined,
  conversationId: string,
): InfiniteData<ConversationCursorData> | undefined {
  if (!data) {
    return data;
  }
  return {
    ...data,
    pages: data.pages
      .map((page) => ({
        ...page,
        conversations: page.conversations.filter((c) => c.conversationId !== conversationId),
      }))
      .filter((page) => page.conversations.length > 0),
  };
}

export function storeEndpointSettings(conversation: TConversation | null) {
  if (!conversation || !canWriteAccountStorage()) {
    return;
  }
  const { endpoint, model } = conversation;
  if (!endpoint) {
    return;
  }
  const lastModel = JSON.parse(localStorage.getItem(LocalStorageKeys.LAST_MODEL) ?? '{}');
  lastModel[endpoint] = model;
  localStorage.setItem(LocalStorageKeys.LAST_MODEL, JSON.stringify(lastModel));
}

// Add
export function addConvoToAllQueries(queryClient: QueryClient, newConvo: TConversation) {
  /* Same reason the upsert path refuses one: the history query excludes temporary
     conversations server-side, so a fork, duplicate or import made while retention
     forces temporary mode would sit in the sidebar until a refetch removed it, and
     would stay there if that refetch failed. */
  if (isTemporaryConversation(newConvo)) {
    return;
  }

  for (const query of findConversationListQueries(queryClient)) {
    /* The unpin path reinserts a row that the update helper may have just marked stale;
       seeding it at page one would clear that invalidation and fabricate a position. */
    const verdict = conversationInsertVerdict(query.queryKey, newConvo);
    if (verdict === 'skip') {
      continue;
    }
    if (verdict === 'refetch') {
      queryClient.invalidateQueries({ queryKey: query.queryKey, refetchType: 'active' });
      continue;
    }
    queryClient.setQueryData<InfiniteData<ConversationCursorData>>(query.queryKey, (oldData) => {
      if (!oldData) {
        return oldData;
      }
      if (
        oldData.pages.some((p) =>
          p.conversations.some((c) => c.conversationId === newConvo.conversationId),
        )
      ) {
        return oldData;
      }
      /** Removing the last loaded row leaves a cache with no pages at all, so the
       * first page has to be recreated rather than spread from `undefined`. */
      const firstPage = oldData.pages[0] ?? { conversations: [], nextCursor: null };
      return {
        ...oldData,
        pages: [
          {
            ...firstPage,
            conversations: [newConvo, ...firstPage.conversations],
          },
          ...oldData.pages.slice(1),
        ],
      };
    });
  }
}

export function upsertConvoInAllQueries(
  queryClient: QueryClient,
  nextConvo: TConversation,
  moveToTop = true,
  readState: 'partial' | 'snapshot' = 'partial',
) {
  if (!nextConvo.conversationId) {
    return;
  }
  const conversationId = nextConvo.conversationId;
  if (readState === 'snapshot') {
    nextConvo = mergeConvoSnapshot(nextConvo, findConvoInAllQueries(queryClient, conversationId));
  }

  /* The history query excludes temporary conversations server-side, so seeding
     one into the list caches would surface it in the sidebar until the next
     refetch, contradicting what temporary mode promises. Enforced here rather
     than at each caller so a future insert path cannot reintroduce the leak. */
  if (isTemporaryConversation(nextConvo)) {
    return;
  }

  const cachedPin = findPinnedConversation(queryClient, conversationId);
  const listConvo = cachedPin
    ? preserveReadState(preserveListFlags(nextConvo, cachedPin), cachedPin)
    : nextConvo;

  /* Root-level SSE updates and resumable settlement go through upsert, not
     update. Merge into any already-cached pin so that path cannot leave the
     section at the old title or position. Carry its list flags into history
     too when the conversation is older than the loaded pages. Do not insert
     into the pinned cache: a new chat is not pinned until the pin mutation
     refetches. */
  updatePinnedConvosQuery(
    queryClient,
    conversationId,
    (found) => ({
      ...found,
      ...listConvo,
      updatedAt: listConvo.updatedAt || (moveToTop ? new Date().toISOString() : found.updatedAt),
    }),
    moveToTop,
  );

  const queries = findConversationListQueries(queryClient);

  for (const query of queries) {
    /* A variant the writers cannot order takes the merge in place and is refetched, so the
       row's new text shows at once while the server decides where it belongs. */
    const newestFirst = queryListsNewestFirst(query.queryKey);
    const verdict = conversationInsertVerdict(query.queryKey, listConvo);
    queryClient.setQueryData<InfiniteData<ConversationCursorData>>(query.queryKey, (oldData) => {
      if (!oldData) {
        return oldData;
      }

      let pageIdx = -1;
      let convoIdx = -1;
      for (let pi = 0; pi < oldData.pages.length; pi++) {
        const ci = oldData.pages[pi].conversations.findIndex(
          (c) => c.conversationId === conversationId,
        );
        if (ci !== -1) {
          pageIdx = pi;
          convoIdx = ci;
          break;
        }
      }

      const now = new Date().toISOString();
      if (pageIdx === -1) {
        if (verdict !== 'insert') {
          return oldData;
        }
        const firstPage = oldData.pages[0] ?? { conversations: [], nextCursor: null };
        return {
          ...oldData,
          pages: [
            {
              ...firstPage,
              conversations: [
                { ...listConvo, updatedAt: listConvo.updatedAt || now },
                ...firstPage.conversations,
              ],
            },
            ...oldData.pages.slice(1),
          ],
        };
      }

      const found = oldData.pages[pageIdx].conversations[convoIdx];
      const updated = preserveListFlags(
        {
          ...found,
          ...listConvo,
          updatedAt: listConvo.updatedAt || (moveToTop ? now : found.updatedAt),
        },
        found,
      );

      if (!conversationBelongsToListQuery(query.queryKey, updated)) {
        return removeConvoFromInfinitePages(oldData, updated.conversationId ?? '');
      }

      if (!moveToTop || !newestFirst || (pageIdx === 0 && convoIdx === 0)) {
        return {
          ...oldData,
          pages: oldData.pages.map((page, pi) =>
            pi === pageIdx
              ? {
                  ...page,
                  conversations: page.conversations.map((c, ci) => (ci === convoIdx ? updated : c)),
                }
              : page,
          ),
        };
      }

      const pages = oldData.pages.map((page, pi) => {
        if (pi === 0 && pageIdx === 0) {
          const conversations = page.conversations.filter((_, ci) => ci !== convoIdx);
          return { ...page, conversations: [updated, ...conversations] };
        }
        if (pi === 0) {
          return { ...page, conversations: [updated, ...page.conversations] };
        }
        if (pi === pageIdx) {
          return {
            ...page,
            conversations: page.conversations.filter((_, ci) => ci !== convoIdx),
          };
        }
        return page;
      });

      return { ...oldData, pages };
    });
    if (queryNeedsServerReconciliation(query.queryKey)) {
      /* Inactive variants are only marked stale: they refresh when something mounts them. */
      queryClient.invalidateQueries({ queryKey: query.queryKey, refetchType: 'active' });
    }
  }
}

export type PinnedConversationsData = {
  conversations: TConversation[];
  nextCursor?: string | null;
};

/** A cached copy of a conversation together with when its query last heard from the server. */
export type ConvoCandidate = ConvoQueryAuthority & { convo: TConversation };

export type ConvoQueryAuthority = {
  heardAt: number;
  fromServer: boolean;
  requestOrder: number;
};

const convoQueryServerFetchedAt = new WeakMap<QueryClient, WeakMap<Query, ConvoQueryAuthority>>();

export const trackConvoQueryAuthority = (
  queryClient: QueryClient,
): WeakMap<Query, ConvoQueryAuthority> => {
  const existing = convoQueryServerFetchedAt.get(queryClient);
  if (existing) {
    return existing;
  }
  const fetchedAt = new WeakMap<Query, ConvoQueryAuthority>();
  const requestOrders = new WeakMap<Query, number>();
  let nextRequestOrder = 0;
  convoQueryServerFetchedAt.set(queryClient, fetchedAt);
  const cache = queryClient.getQueryCache();
  for (const query of cache.getAll()) {
    fetchedAt.set(query, {
      heardAt: query.state.dataUpdatedAt || Date.now(),
      fromServer: false,
      requestOrder: 0,
    });
  }
  cache.subscribe((event) => {
    const { query } = event;
    const root = query.queryKey[0];
    if (
      root !== QueryKeys.allConversations &&
      root !== QueryKeys.pinnedConversations &&
      root !== QueryKeys.runningConversation &&
      root !== QueryKeys.conversation
    ) {
      return;
    }
    if (event.type === 'updated' && event.action.type === 'fetch') {
      requestOrders.set(query, ++nextRequestOrder);
    }
    const fromServer =
      event.type === 'updated' && event.action.type === 'success' && event.action.manual !== true;
    if (fromServer || !fetchedAt.has(query)) {
      fetchedAt.set(query, {
        heardAt: query.state.dataUpdatedAt || Date.now(),
        fromServer,
        requestOrder: fromServer ? (requestOrders.get(query) ?? 0) : 0,
      });
    }
  });
  return fetchedAt;
};

/**
 * Returns the authority timestamp for a cached conversation query.
 *
 * The cache subscription is shared by all selectors and lives with the QueryClient, not a
 * mounted component. Local cache writes never advance authority; weak query keys prevent a
 * removed variant from lending its authority to a later query with the same hash.
 */
export const convoQueryAuthority = (
  queryClient: QueryClient,
  query: Query,
): ConvoQueryAuthority => {
  const fetchedAt = trackConvoQueryAuthority(queryClient);
  if (!fetchedAt.has(query)) {
    fetchedAt.set(query, {
      heardAt: query.state.dataUpdatedAt || Date.now(),
      fromServer: false,
      requestOrder: 0,
    });
  }
  return fetchedAt.get(query)!;
};

/** Also the ceiling on `interface.replyNotifications.focusedRefreshMs`, the refresh that renews
 *  the discovery snapshot; the two have to move together. */
const AGGREGATE_CACHE_AUTHORITY_AGE_MS = 5 * 60_000;

export const isAggregateQueryAuthoritative = (queryClient: QueryClient, query: Query): boolean => {
  if (query.getObserversCount() > 0) {
    return true;
  }
  return (
    Date.now() - convoQueryAuthority(queryClient, query).heardAt <= AGGREGATE_CACHE_AUTHORITY_AGE_MS
  );
};
/**
 * Picks whichever cached copy of a conversation carries the newest read state.
 *
 * The same row is cached once per list variant (unfiltered, per project, per tag, pinned, plus
 * the point query for the open conversation), and only the mounted ones refetch. Taking the
 * first copy found would let an older variant shadow a newer reply, and the caller would read a
 * conversation as caught up while the visible row still shows its dot.
 *
 * The reply stamp decides, since that one only moves forward. The catch-up cannot break the tie:
 * "mark as unread" clears it outright, so a fresh `undefined` is newer than a stale stamp and
 * comparing the values would pick the stale copy. Server reads are ordered by when their
 * requests started, not when they completed; a delayed older response must not win the tie.
 */
export const freshestCandidate = (
  a: ConvoCandidate | undefined,
  b: ConvoCandidate | undefined,
): ConvoCandidate | undefined => {
  if (!a) {
    return b;
  }
  if (!b) {
    return a;
  }
  const responseDelta = (b.convo.lastResponseAt ?? '').localeCompare(a.convo.lastResponseAt ?? '');
  if (responseDelta !== 0) {
    return responseDelta > 0 ? b : a;
  }
  if (b.fromServer !== a.fromServer) {
    return b.fromServer ? b : a;
  }
  if (b.requestOrder !== a.requestOrder) {
    return b.requestOrder > a.requestOrder ? b : a;
  }
  return b.heardAt > a.heardAt ? b : a;
};

const candidateFrom = (
  queryClient: QueryClient,
  query: Query,
  convo: TConversation | undefined,
): ConvoCandidate | undefined =>
  convo ? { convo, ...convoQueryAuthority(queryClient, query) } : undefined;
/** Reads a pin out of whichever cached bookmark variant holds it. Single-conversation
 * responses omit server-derived fields like `isShared`, so callers that insert one
 * elsewhere need the cached row to carry them over. */
export function findPinnedConversation(
  queryClient: QueryClient,
  conversationId: string,
): TConversation | undefined {
  return findPinnedCandidate(queryClient, conversationId)?.convo;
}

/** Keyed by the active bookmark filter, so a pin is cached once per variant and only the
 *  mounted ones refetch; reduced for the same reason the chats list is. */
function findPinnedCandidate(
  queryClient: QueryClient,
  conversationId: string,
  queries: readonly Query[] = queryClient
    .getQueryCache()
    .findAll([QueryKeys.pinnedConversations], { exact: false }),
): ConvoCandidate | undefined {
  let freshest: ConvoCandidate | undefined;
  for (const query of queries) {
    if (!isAggregateQueryAuthoritative(queryClient, query)) {
      continue;
    }
    const data = query.state.data as PinnedConversationsData | undefined;
    const found = data?.conversations.find((c) => c.conversationId === conversationId);
    freshest = freshestCandidate(freshest, candidateFrom(queryClient, query, found));
  }
  return freshest;
}
type ReplyProof = {
  conversationId: string;
  lastResponseAt: string;
  locallyCommitted?: boolean;
  serverFetched?: boolean;
};

const messagesReplyProofs = new WeakMap<QueryClient, WeakMap<TMessage[], ReplyProof>>();

function markReplyProof(
  queryClient: QueryClient,
  conversationId: string,
  lastResponseAt: string,
  source: 'local' | 'server',
  messages: TMessage[] | undefined = queryClient.getQueryData<TMessage[]>([
    QueryKeys.messages,
    conversationId,
  ]),
): void {
  if (messages == null) {
    return;
  }
  let commits = messagesReplyProofs.get(queryClient);
  if (commits == null) {
    commits = new WeakMap();
    messagesReplyProofs.set(queryClient, commits);
  }
  const previous = commits.get(messages);
  const proof =
    previous?.conversationId === conversationId && previous.lastResponseAt === lastResponseAt
      ? previous
      : { conversationId, lastResponseAt };
  if (source === 'local') {
    proof.locallyCommitted = true;
  } else {
    proof.serverFetched = true;
  }
  commits.set(messages, proof);
}

/**
 * Records the exact messages cache object written by a durable SSE terminal event. The marker is
 * intentionally explicit: arbitrary manual cache writes (streaming tokens, optimistic user
 * messages, or list merges) are not evidence that the stamped reply has rendered.
 */
export function markLocallyCommittedReply(
  queryClient: QueryClient,
  conversationId: string,
  lastResponseAt: string,
): void {
  markReplyProof(queryClient, conversationId, lastResponseAt, 'local');
}

/** Records a successful server messages fetch against the exact cache object it committed. */
export function markServerFetchedReply(
  queryClient: QueryClient,
  conversationId: string,
  lastResponseAt: string,
  messages: TMessage[],
): void {
  markReplyProof(queryClient, conversationId, lastResponseAt, 'server', messages);
}

/**
 * Proves a history fetched before its conversation record was cached, as a URL load's prefetch
 * is. Such a fetch had no reply stamp to capture, so the proof comes from the content instead:
 * the history must hold the exact reply the record names. A reply newer than the fetch names a
 * message the history lacks, so it stays unproven and the seen check loads it.
 */
export function proveFetchedReplyByIdentity(
  queryClient: QueryClient,
  conversationId: string,
  messages: TMessage[],
): boolean {
  const convo = findConvoInAllQueries(queryClient, conversationId);
  const { lastResponseAt, lastResponseMessageId } = convo ?? {};
  if (!lastResponseAt || !lastResponseMessageId || convo?.lastResponseIsManual === true) {
    return false;
  }
  if (!messages.some((message) => message.messageId === lastResponseMessageId)) {
    return false;
  }
  markServerFetchedReply(queryClient, conversationId, lastResponseAt, messages);
  return true;
}

function hasReplyProof(
  queryClient: QueryClient,
  conversationId: string,
  lastResponseAt: string,
  source: 'local' | 'server',
): boolean {
  const messages = queryClient.getQueryData<TMessage[]>([QueryKeys.messages, conversationId]);
  if (messages == null) {
    return false;
  }
  const proof = messagesReplyProofs.get(queryClient)?.get(messages);
  return (
    proof?.conversationId === conversationId &&
    proof.lastResponseAt === lastResponseAt &&
    (source === 'local' ? proof.locallyCommitted === true : proof.serverFetched === true)
  );
}

/** Confirms that the terminal event's exact messages cache entry still owns this stamp. */
export function hasLocallyCommittedReply(
  queryClient: QueryClient,
  conversationId: string,
  lastResponseAt: string,
): boolean {
  return hasReplyProof(queryClient, conversationId, lastResponseAt, 'local');
}

/** Confirms that a successful server fetch's exact messages cache entry still owns this stamp. */
export function hasServerFetchedReply(
  queryClient: QueryClient,
  conversationId: string,
  lastResponseAt: string,
): boolean {
  const query = queryClient.getQueryCache().find([QueryKeys.messages, conversationId]);
  if (query) reconcileMessagesReply(queryClient, query);
  return hasReplyProof(queryClient, conversationId, lastResponseAt, 'server');
}
type MessagesReplyFetch = {
  stamp: string | undefined;
  acceptedServerResult: boolean;
};

const messagesReplyFetches = new WeakMap<Query, MessagesReplyFetch>();
const messagesReplyTracking = new WeakSet<QueryClient>();
const eligibleMessagesReplies = new WeakSet<Query>();

function reconcileMessagesReply(queryClient: QueryClient, query: Query): void {
  if (!eligibleMessagesReplies.has(query) || query.state.isInvalidated) {
    return;
  }
  const messages = query.state.data;
  if (
    Array.isArray(messages) &&
    proveFetchedReplyByIdentity(queryClient, query.queryKey[1] as string, messages as TMessage[])
  ) {
    eligibleMessagesReplies.delete(query);
  }
}

function trackMessagesReplyFetches(queryClient: QueryClient): void {
  if (messagesReplyTracking.has(queryClient)) {
    return;
  }
  messagesReplyTracking.add(queryClient);
  queryClient.getQueryCache().subscribe((event) => {
    const root = event.query.queryKey[0];
    if (root !== QueryKeys.messages) {
      if (
        event.type === 'updated' &&
        event.action.type === 'success' &&
        (root === QueryKeys.conversation || root === QueryKeys.runningConversation)
      ) {
        const query = queryClient
          .getQueryCache()
          .find([QueryKeys.messages, event.query.queryKey[1]]);
        if (query) reconcileMessagesReply(queryClient, query);
      }
      return;
    }
    if (event.type === 'removed') {
      messagesReplyFetches.delete(event.query);
      eligibleMessagesReplies.delete(event.query);
      return;
    }
    if (event.type !== 'updated') {
      return;
    }
    eligibleMessagesReplies.delete(event.query);
    const pending = messagesReplyFetches.get(event.query);
    messagesReplyFetches.delete(event.query);
    const action = event.action;
    if (action.type !== 'success' || action.manual === true || !pending?.acceptedServerResult) {
      return;
    }
    const committedMessages = event.query.state.data;
    if (!Array.isArray(committedMessages)) {
      return;
    }
    if (pending.stamp != null) {
      markServerFetchedReply(
        queryClient,
        event.query.queryKey[1] as string,
        pending.stamp,
        committedMessages as TMessage[],
      );
      return;
    }
    eligibleMessagesReplies.add(event.query);
    reconcileMessagesReply(queryClient, event.query);
  });
}

/**
 * Captures the reply stamp when known. An accepted unstamped fetch remains eligible for identity
 * proof when its record arrives; query ownership keeps abandoned histories collectible.
 */
export function beginMessagesReplyFetch(
  queryClient: QueryClient,
  conversationId: string,
  stamp: string | undefined,
): MessagesReplyFetch | undefined {
  trackMessagesReplyFetches(queryClient);
  const query = queryClient.getQueryCache().find([QueryKeys.messages, conversationId]);
  if (query == null) {
    return undefined;
  }
  eligibleMessagesReplies.delete(query);
  const request: MessagesReplyFetch = { stamp, acceptedServerResult: false };
  messagesReplyFetches.set(query, request);
  return request;
}

/** Arms a request record only when its server result won the concurrent-cache race. */
export function completeMessagesReplyFetch(
  queryClient: QueryClient,
  conversationId: string,
  request: MessagesReplyFetch | undefined,
  acceptedServerResult: boolean,
): void {
  if (request == null) {
    return;
  }
  const query = queryClient.getQueryCache().find([QueryKeys.messages, conversationId]);
  if (query == null || messagesReplyFetches.get(query) !== request) {
    return;
  }
  if (!acceptedServerResult) {
    messagesReplyFetches.delete(query);
    return;
  }
  request.acceptedServerResult = true;
}

/**
 * Applies the stamps a completed run reported to the sidebar caches.
 *
 * The list is a separate cache from the conversation the chat itself holds, and nothing else
 * writes to it once a run completes. Only the server's own values are written: the seen
 * acknowledgement is bound to whatever stamp the client observed, so inventing one from the
 * browser clock would offer the server a value it cannot match.
 *
 * Two responses to one conversation can finish out of order, and an away poll or a completion
 * merge can have delivered the newer stamp already, so an older one is dropped rather than
 * written: walking the read state backwards would let the newer reply arrive a second time.
 * The reply also moved `updatedAt` server-side, and another conversation can have taken the top
 * of the list while this one streamed, so the row is carried to its new position rather than
 * left at the date and place its run started with.
 *
 * An advancing stamp resets catch-up to the unseen watermark, mirroring the write the
 * server made: a cached acknowledgement dated ahead of the new reply, which replica clock skew
 * can produce, would otherwise classify a reply nobody has read as seen, and the completion
 * watcher skips its own fetch precisely because this handler already moved the stamp.
 */
export function applyServerReplyStamp(
  queryClient: QueryClient,
  conversationId: string,
  {
    lastResponseAt,
    lastResponseMessageId,
    updatedAt,
  }: { lastResponseAt: string; lastResponseMessageId?: string; updatedAt?: string },
): void {
  const cached = findConvoInAllQueries(queryClient, conversationId);
  if (cached?.lastResponseAt != null && lastResponseAt < cached.lastResponseAt) {
    return;
  }
  const advances = cached?.lastResponseAt == null || lastResponseAt > cached.lastResponseAt;
  updateConvoInAllQueries(
    queryClient,
    conversationId,
    (convo) => ({
      ...convo,
      lastResponseAt,
      lastResponseMessageId: lastResponseMessageId ?? convo.lastResponseMessageId,
      lastResponseIsManual: undefined,
      isMarkedUnread: advances ? false : convo.isMarkedUnread,
      lastSeenAt: advances ? UNSEEN_REPLY_WATERMARK : convo.lastSeenAt,
      updatedAt: updatedAt ?? convo.updatedAt,
    }),
    updatedAt != null && updatedAt > (cached?.updatedAt ?? ''),
  );
}

/**
 * Flags the sidebar owns rather than the chat: `isShared` is derived per list request from
 * the shared-links collection, and `pinned` is set by the pin mutation alone. Neither is
 * carried by the single-conversation payloads callers swap in wholesale, so an omitted flag
 * means "unchanged" rather than "cleared".
 */
const listFlags = ['isShared', 'pinned'] as const;

function preserveListFlags(next: TConversation, found: TConversation): TConversation {
  const carried = listFlags.filter((flag) => next[flag] === undefined && found[flag] !== undefined);
  /* A creation date never changes, and a chat started in this tab holds a blank one in the
     pane until the server's record reaches it. */
  const dateless = !next.createdAt && !!found.createdAt;
  if (carried.length === 0 && !dateless) {
    return next;
  }
  const merged = { ...next };
  for (const flag of carried) {
    merged[flag] = found[flag];
  }
  if (dateless) {
    merged.createdAt = found.createdAt;
  }
  return merged;
}

export type ConvoSnapshotFence = { superseded: boolean };

type ConvoReadAuthority = {
  readToken?: number;
  snapshots: Set<ConvoSnapshotFence>;
};

const convoReadAuthorities = new WeakMap<QueryClient, Map<string, ConvoReadAuthority>>();

function convoReadAuthority(queryClient: QueryClient, conversationId: string): ConvoReadAuthority {
  let records = convoReadAuthorities.get(queryClient);
  if (!records) {
    records = new Map();
    convoReadAuthorities.set(queryClient, records);
  }
  let authority = records.get(conversationId);
  if (!authority) {
    authority = { snapshots: new Set() };
    records.set(conversationId, authority);
  }
  return authority;
}

function releaseConvoReadAuthority(queryClient: QueryClient, conversationId: string): void {
  const records = convoReadAuthorities.get(queryClient);
  const authority = records?.get(conversationId);
  if (authority?.readToken == null && authority?.snapshots.size === 0) {
    records?.delete(conversationId);
  }
}

/** Authority records live only while a read write or server snapshot is pending. */
export function beginConvoSnapshot(
  queryClient: QueryClient,
  conversationId: string,
): ConvoSnapshotFence {
  const authority = convoReadAuthority(queryClient, conversationId);
  const fence = { superseded: authority.readToken != null };
  authority.snapshots.add(fence);
  return fence;
}

export function endConvoSnapshot(
  queryClient: QueryClient,
  conversationId: string,
  fence: ConvoSnapshotFence | undefined,
): void {
  if (fence) convoReadAuthorities.get(queryClient)?.get(conversationId)?.snapshots.delete(fence);
  releaseConvoReadAuthority(queryClient, conversationId);
}

export function supersedeConvoSnapshots(
  queryClient: QueryClient,
  conversationId: string,
  readToken: number,
): void {
  const authority = convoReadAuthority(queryClient, conversationId);
  authority.readToken = readToken;
  for (const fence of authority.snapshots) fence.superseded = true;
}

export function endConvoReadIntent(
  queryClient: QueryClient,
  conversationId: string,
  readToken: number | undefined,
): void {
  const authority = convoReadAuthorities.get(queryClient)?.get(conversationId);
  if (authority && authority.readToken === readToken) delete authority.readToken;
  releaseConvoReadAuthority(queryClient, conversationId);
}

export async function fetchConvoSnapshot(
  queryClient: QueryClient,
  conversationId: string,
  fetch: () => Promise<TConversation>,
): Promise<TConversation> {
  const fence = beginConvoSnapshot(queryClient, conversationId);
  try {
    const record = await fetch();
    return record == null
      ? record
      : mergeConvoSnapshot(
          record,
          findConvoInAllQueries(queryClient, conversationId),
          fence.superseded,
        );
  } finally {
    endConvoSnapshot(queryClient, conversationId, fence);
  }
}

/** Full server snapshots clear omitted read fields; partial UI patches preserve them. */
export function mergeConvoSnapshot(
  snapshot: TConversation,
  cached?: TConversation,
  preferCachedReadState = false,
): TConversation {
  const state =
    cached?.lastResponseAt != null &&
    (snapshot.lastResponseAt == null ||
      snapshot.lastResponseAt < cached.lastResponseAt ||
      (snapshot.lastResponseAt === cached.lastResponseAt &&
        (preferCachedReadState ||
          (snapshot.lastSeenAt === UNSEEN_REPLY_WATERMARK &&
            cached.lastSeenAt !== UNSEEN_REPLY_WATERMARK))))
      ? cached
      : snapshot;
  return {
    ...snapshot,
    lastResponseAt: state.lastResponseAt,
    lastResponseMessageId: state.lastResponseMessageId,
    lastResponseIsManual: state.lastResponseIsManual,
    isMarkedUnread: state.isMarkedUnread,
    lastSeenAt: state.lastSeenAt,
  };
}

const preserveReadState = (next: TConversation, found: TConversation): TConversation => {
  const merged = { ...next };
  if (!('lastResponseAt' in next)) {
    merged.lastResponseAt = found.lastResponseAt;
  }
  if (!('lastResponseMessageId' in next)) {
    merged.lastResponseMessageId = found.lastResponseMessageId;
  }
  if (!('lastResponseIsManual' in next)) {
    merged.lastResponseIsManual = found.lastResponseIsManual;
  }
  if (!('isMarkedUnread' in next)) {
    merged.isMarkedUnread =
      next.lastResponseAt != null &&
      (found.lastResponseAt == null || next.lastResponseAt > found.lastResponseAt)
        ? undefined
        : found.isMarkedUnread;
  }
  if (!('lastSeenAt' in next)) {
    merged.lastSeenAt = found.lastSeenAt;
  }
  return merged;
};

/**
 * Read state the sidebar owns for the same reason: `lastResponseAt` is stamped by the server as
 * a reply persists, `lastResponseMessageId` identifies the stamped reply, `lastResponseIsManual`
 * records synthetic unread markers, and `lastSeenAt` by the seen mutation, none of which reaches
 * the chat's own conversation state. Stripped rather than carried, so `updateConvoInAllQueries`
 * falls back to whatever the list caches already hold.
 */
const chatOwnedStaleFields = [
  ...listFlags,
  'lastResponseAt',
  'lastResponseMessageId',
  'lastResponseIsManual',
  'isMarkedUnread',
  'lastSeenAt',
] as const;

/**
 * A chat's conversation state snapshots the sidebar's fields when the chat is opened and never
 * hears about a later change: pinning an open chat leaves a stale `pinned: false` on it, and
 * reading a reply leaves the catch-up it was opened with. Strip them before that state reaches
 * the list caches, or the next message would write the stale values back over the sidebar,
 * dropping the chat out of Pinned or lighting an unread dot the user has already cleared.
 */
export function withoutListFlags(conversation: TConversation): TConversation {
  if (chatOwnedStaleFields.every((field) => conversation[field] === undefined)) {
    return conversation;
  }
  const stripped = { ...conversation };
  for (const field of chatOwnedStaleFields) {
    delete stripped[field];
  }
  return stripped;
}

/**
 * The pinned sidebar section is fed by its own request rather than by the paginated
 * chats list, so every edit that reaches the chats cache has to reach this one too or
 * the section keeps showing a stale title, or a chat that is no longer pinned.
 */
function updatePinnedConvosQuery(
  queryClient: QueryClient,
  conversationId: string,
  updater: (c: TConversation) => TConversation | null,
  moveToTop = false,
) {
  /* Keyed by the active bookmark filter, so every cached variant has to be touched
     rather than only the unfiltered one. */
  const queries = queryClient
    .getQueryCache()
    .findAll([QueryKeys.pinnedConversations], { exact: false });

  for (const query of queries) {
    queryClient.setQueryData<PinnedConversationsData>(query.queryKey, (oldData) => {
      if (!oldData) {
        return oldData;
      }
      const index = oldData.conversations.findIndex((c) => c.conversationId === conversationId);
      if (index === -1) {
        return oldData;
      }
      const found = oldData.conversations[index];
      const updated = updater(found);
      const merged = updated && preserveReadState(preserveListFlags(updated, found), found);
      if (!merged || merged.pinned !== true) {
        return {
          ...oldData,
          conversations: oldData.conversations.filter((_, i) => i !== index),
        };
      }

      /* The server returns pins newest-first, so a pin that just received a message has
         to lead the section the same way it leads the chats list. The SSE payload can
         still carry the previous turn's `updatedAt`, so refresh it exactly as the chats
         cache does: anything that sorts this list afterwards would otherwise read the
         stale value and undo the move. */
      if (moveToTop) {
        const rest = oldData.conversations.filter((_, i) => i !== index);
        const updatedAt =
          merged.updatedAt !== found.updatedAt ? merged.updatedAt : new Date().toISOString();
        return {
          ...oldData,
          conversations: [{ ...merged, updatedAt }, ...rest],
        };
      }

      return {
        ...oldData,
        conversations: oldData.conversations.map((c, i) => (i === index ? merged : c)),
      };
    });
  }
}

// Update
/**
 * Whether any cache the unseen aggregate reads holds this conversation.
 *
 * The point query is deliberately excluded: it holds the conversation the user opened by URL,
 * which `useUnseenConversations` neither scans nor subscribes to, so a row present only there
 * still needs the chats list refetched before it can reach the badge or the alerts.
 */
export function isConvoInAggregateCaches(
  queryClient: QueryClient,
  conversationId: string,
): boolean {
  const queries = queryClient
    .getQueryCache()
    .findAll([QueryKeys.allConversations], { exact: false });

  for (const query of queries) {
    if (!isAggregateQueryAuthoritative(queryClient, query)) {
      continue;
    }
    const data = queryClient.getQueryData<InfiniteData<ConversationCursorData>>(query.queryKey);
    if (findConversationInInfinite(data, conversationId)) {
      return true;
    }
  }
  return findPinnedConversation(queryClient, conversationId) !== undefined;
}

/**
 * Reads a conversation out of the cached queries that hold it.
 *
 * Callers that only need a point-in-time answer use this instead of subscribing to the list,
 * which keeps event-driven checks off the render path.
 *
 * Every list prefix `updateConvoInAllQueries` writes is read here, archive included: a row the
 * user reached from the archived view lives only in that cache, and a lookup that missed it
 * would take no baseline for an optimistic write and find nothing to roll back afterwards.
 *
 * The pinned section is fed by its own request, so a pin older than the loaded chat pages lives
 * only there. Missing it would leave such a row's unseen dot stuck: the caller would read the
 * conversation as absent, and absent reads as caught up.
 */
export function findConvoInAllQueries(
  queryClient: QueryClient,
  conversationId: string,
): TConversation | undefined {
  /* The message list asks for its conversation on every streamed frame, so the cache is walked
     once here for both kinds of list, a query in hand is read from its own state, and the two
     single-conversation queries are fetched by hash. `findAll`, `find` and `getQueryData` each
     walk every query in the cache. */
  const cache = queryClient.getQueryCache();
  /** One bucket per list prefix, read in `CONVERSATION_LIST_KEYS` order as `findAll` gave them. */
  const lists: Query[][] = CONVERSATION_LIST_KEYS.map(() => []);
  const pinned: Query[] = [];
  for (const query of cache.getAll()) {
    const root = query.queryKey[0];
    if (root === QueryKeys.pinnedConversations) {
      pinned.push(query);
      continue;
    }
    const list = CONVERSATION_LIST_KEYS.findIndex((listKey) => listKey === root);
    if (list !== -1) {
      lists[list].push(query);
    }
  }

  let freshest: ConvoCandidate | undefined;
  for (const query of lists.flat()) {
    if (!isAggregateQueryAuthoritative(queryClient, query)) {
      continue;
    }
    const data = query.state.data as InfiniteData<ConversationCursorData> | undefined;
    freshest = freshestCandidate(
      freshest,
      candidateFrom(queryClient, query, findConversationInInfinite(data, conversationId)),
    );
  }
  freshest = freshestCandidate(freshest, findPinnedCandidate(queryClient, conversationId, pinned));

  const runningQuery = cache.get(hashQueryKey([QueryKeys.runningConversation, conversationId]));
  if (runningQuery) {
    freshest = freshestCandidate(
      freshest,
      candidateFrom(
        queryClient,
        runningQuery,
        (runningQuery.state.data as TConversation | null | undefined) ?? undefined,
      ),
    );
  }

  /* The conversation opened by URL is loaded into its own point query, and an old one need not
     appear in any loaded list page at all. Without this it would read as absent, absent reads
     as caught up, and the reply the user is looking at would never be acknowledged. */
  const pointQuery = cache.get(hashQueryKey([QueryKeys.conversation, conversationId]));
  return freshestCandidate(
    freshest,
    pointQuery
      ? candidateFrom(queryClient, pointQuery, pointQuery.state.data as TConversation | undefined)
      : undefined,
  )?.convo;
}

export type { ConvoTitleState };

/** Manual revisions are monotonic even when reply snapshots or request order disagree. */
export function findManualConvoTitleInAllQueries(
  queryClient: QueryClient,
  conversationId: string,
  incoming?: ConvoTitleState,
): ConvoTitleState | undefined {
  let newest = incoming?.titleSetByUser ? incoming : undefined;
  const consider = (candidate: TConversation | undefined | null) => {
    if (
      candidate?.conversationId === conversationId &&
      candidate.titleSetByUser &&
      (!newest || (candidate.titleRevision ?? 0) > (newest.titleRevision ?? 0))
    ) {
      newest = candidate;
    }
  };
  for (const query of queryClient.getQueryCache().getAll()) {
    const [root, id] = query.queryKey;
    if (root === QueryKeys.allConversations || root === QueryKeys.archivedConversations) {
      const data = queryClient.getQueryData<InfiniteData<ConversationCursorData>>(query.queryKey);
      for (const page of data?.pages ?? []) {
        for (const convo of page.conversations) {
          consider(convo);
        }
      }
    } else if (root === QueryKeys.pinnedConversations) {
      const data = queryClient.getQueryData<PinnedConversationsData>(query.queryKey);
      for (const convo of data?.conversations ?? []) {
        consider(convo);
      }
    } else if (
      (root === QueryKeys.conversation || root === QueryKeys.runningConversation) &&
      id === conversationId
    ) {
      consider(queryClient.getQueryData<TConversation | null>(query.queryKey));
    }
  }
  return (
    newest && {
      title: newest.title,
      titleSetByUser: newest.titleSetByUser,
      titleRevision: newest.titleRevision,
    }
  );
}

type RunningRemovalState = {
  owner?: string;
  all: boolean;
  removed: Set<string>;
  visible: Set<string>;
};

const removedRunningQueries = new WeakMap<QueryClient, RunningRemovalState>();

function runningRemovalState(queryClient: QueryClient): RunningRemovalState {
  const owner = getSessionPrincipal();
  const existing = removedRunningQueries.get(queryClient);
  if (existing) {
    if (existing.owner !== owner) {
      existing.owner = owner;
      existing.all = false;
      existing.removed.clear();
      existing.visible.clear();
    }
    return existing;
  }
  const state: RunningRemovalState = {
    owner,
    all: false,
    removed: new Set(),
    visible: new Set(),
  };
  removedRunningQueries.set(queryClient, state);
  const cache = queryClient.getQueryCache();
  cache.subscribe((event) => {
    if (event.type === 'removed' && cache.getAll().length === 0) {
      state.all = false;
      state.removed.clear();
      state.visible.clear();
    }
  });
  return state;
}

function runningWasRemoved(queryClient: QueryClient, conversationId: string): boolean {
  const existing = removedRunningQueries.get(queryClient);
  if (
    !existing ||
    (!existing.removed.has(conversationId) &&
      (!existing.all || existing.visible.has(conversationId)))
  ) {
    return false;
  }
  const state = runningRemovalState(queryClient);
  return state.removed.has(conversationId) || (state.all && !state.visible.has(conversationId));
}

/** Records explicit removal independently of whether a Running query exists. */
export function markRunningRemoval(queryClient: QueryClient, conversationId?: string): void {
  const state = runningRemovalState(queryClient);
  if (conversationId === undefined) {
    state.all = true;
    state.removed.clear();
    state.visible.clear();
    return;
  }
  if (state.all) {
    state.visible.delete(conversationId);
  } else {
    state.removed.add(conversationId);
  }
}

/** Accepts only the current server result; a visible result releases a removal fence. */
export function acceptRunningConversation(
  queryClient: QueryClient,
  conversationId: string,
  conversation: TConversation,
): boolean {
  const query = queryClient.getQueryCache().find([QueryKeys.runningConversation, conversationId]);
  if (!query || query.state.data !== conversation) {
    return false;
  }
  if (conversation.isArchived === true || isTemporaryConversation(conversation)) {
    markRunningRemoval(queryClient, conversationId);
    return false;
  }
  const existing = removedRunningQueries.get(queryClient);
  if (existing) {
    const state = runningRemovalState(queryClient);
    state.removed.delete(conversationId);
    if (state.all) {
      state.visible.add(conversationId);
    }
  }
  return true;
}

export function updateConvoInAllQueries(
  queryClient: QueryClient,
  conversationId: string,
  updater: (c: TConversation) => TConversation,
  moveToTop = false,
) {
  const runningKey = [QueryKeys.runningConversation, conversationId];
  const runningState = queryClient.getQueryState<TConversation | null>(runningKey);
  const removed = runningState != null && runningWasRemoved(queryClient, conversationId);
  const cached =
    !removed && runningState && runningState.data == null
      ? findConvoInAllQueries(queryClient, conversationId)
      : undefined;
  const cachedPin = cached && findPinnedConversation(queryClient, conversationId);
  const initialRow =
    cached && cachedPin
      ? { ...cached, pinned: cachedPin.pinned, isShared: cachedPin.isShared ?? cached.isShared }
      : cached;
  const restartInitialFetch =
    !removed &&
    runningState?.fetchStatus === 'fetching' &&
    runningState.data == null &&
    !initialRow;

  if (!removed) {
    void queryClient.cancelQueries({ queryKey: runningKey, exact: true });
  }
  queryClient.setQueryData<TConversation>([QueryKeys.conversation, conversationId], (current) =>
    current ? updater(current) : current,
  );
  if (!removed) {
    queryClient.setQueryData<TConversation | null>(runningKey, (current) => {
      const previous = current ?? initialRow;
      if (!previous) {
        return current;
      }
      const next = preserveReadState(preserveListFlags(updater(previous), previous), previous);
      return moveToTop && next.updatedAt === previous.updatedAt
        ? { ...next, updatedAt: new Date().toISOString() }
        : next;
    });
  }
  updatePinnedConvosQuery(queryClient, conversationId, updater, moveToTop);

  const queries = findConversationListQueries(queryClient);

  for (const query of queries) {
    /* A variant ordered by a key the client cannot place a row against keeps its positions
       and is refetched instead: a rename also moves a row under a title sort. */
    const newestFirst = queryListsNewestFirst(query.queryKey);
    queryClient.setQueryData<InfiniteData<ConversationCursorData>>(query.queryKey, (oldData) => {
      if (!oldData) {
        return oldData;
      }

      // Find conversation location (single pass with early exit)
      let pageIdx = -1;
      let convoIdx = -1;
      for (let pi = 0; pi < oldData.pages.length; pi++) {
        const ci = oldData.pages[pi].conversations.findIndex(
          (c) => c.conversationId === conversationId,
        );
        if (ci !== -1) {
          pageIdx = pi;
          convoIdx = ci;
          break;
        }
      }

      if (pageIdx === -1) {
        return oldData;
      }

      const found = oldData.pages[pageIdx].conversations[convoIdx];
      /** Callers that swap in a server response or the chat's own state wholesale (rename,
       * pin, SSE updates) omit the sidebar-only flags, which would otherwise drop the
       * shared badge and push a pinned chat back into the date groups. The unseen-reply
       * fields are absent from those payloads too, but they are carried on key presence rather
       * than on value: a present-but-undefined field is an explicit clear. */
      const next = updater(found);
      const merged: TConversation = preserveReadState(preserveListFlags(next, found), found);
      /* `moveToTop` normally refreshes the date itself, because callers that swap in an SSE
         payload can carry the previous turn's `updatedAt`. A caller that deliberately changed
         it is naming the server's own value, which is the more accurate one to keep. */
      const updated = moveToTop
        ? {
            ...merged,
            updatedAt:
              merged.updatedAt !== found.updatedAt ? merged.updatedAt : new Date().toISOString(),
          }
        : merged;

      if (!conversationBelongsToListQuery(query.queryKey, updated)) {
        return removeConvoFromInfinitePages(oldData, conversationId);
      }

      // If not moving to top, or already at top of page 0, update in place
      if (!moveToTop || !newestFirst || (pageIdx === 0 && convoIdx === 0)) {
        return {
          ...oldData,
          pages: oldData.pages.map((page, pi) =>
            pi === pageIdx
              ? {
                  ...page,
                  conversations: page.conversations.map((c, ci) => (ci === convoIdx ? updated : c)),
                }
              : page,
          ),
        };
      }

      // Move to top: only modify affected pages
      const newPages = oldData.pages.map((page, pi) => {
        if (pi === 0 && pageIdx === 0) {
          // Source is page 0: remove from current position, add to front
          const convos = page.conversations.filter((_, ci) => ci !== convoIdx);
          return { ...page, conversations: [updated, ...convos] };
        }
        if (pi === 0) {
          // Add to front of page 0
          return { ...page, conversations: [updated, ...page.conversations] };
        }
        if (pi === pageIdx) {
          // Remove from source page
          return {
            ...page,
            conversations: page.conversations.filter((_, ci) => ci !== convoIdx),
          };
        }
        return page;
      });

      return { ...oldData, pages: newPages };
    });
    if (queryNeedsServerReconciliation(query.queryKey)) {
      /* Inactive variants are only marked stale: they refresh when something mounts them. */
      queryClient.invalidateQueries({ queryKey: query.queryKey, refetchType: 'active' });
    }
  }
  if (restartInitialFetch) {
    void queryClient.invalidateQueries({ queryKey: runningKey, exact: true });
  }
}

// Remove
export function removeConvoFromAllQueries(queryClient: QueryClient, conversationId: string) {
  const runningKey = [QueryKeys.runningConversation, conversationId];
  markRunningRemoval(queryClient, conversationId);
  void queryClient.cancelQueries({ queryKey: runningKey, exact: true });
  updatePinnedConvosQuery(queryClient, conversationId, () => null);
  queryClient.setQueryData<TConversation | null>(runningKey, (current) =>
    current === undefined ? current : null,
  );

  const queries = findConversationListQueries(queryClient);

  for (const query of queries) {
    queryClient.setQueryData<InfiniteData<ConversationCursorData>>(query.queryKey, (oldData) => {
      if (!oldData) {
        return oldData;
      }
      return {
        ...oldData,
        pages: oldData.pages
          .map((page) => ({
            ...page,
            conversations: page.conversations.filter((c) => c.conversationId !== conversationId),
          }))
          .filter((page) => page.conversations.length > 0),
      };
    });
  }
}
