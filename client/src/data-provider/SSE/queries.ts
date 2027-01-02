import { useEffect, useMemo, useRef, useState } from 'react';
import { ACTIVE_JOBS_SUCCESSOR_GRACE_MS } from '@librechat/chat/react';
import { useQuery, useQueries, useQueryClient } from '@tanstack/react-query';
import {
  MAX_RETRIES,
  getReconnectDelay,
  getRetryAfterDelay,
  isServerNotReadyError,
} from '@librechat/chat';
import {
  apiBaseUrl,
  Constants,
  encodePathSegment,
  QueryKeys,
  request,
  dataService,
} from 'librechat-data-provider';
import type {
  ChatEvent,
  ChatTransport,
  TConversation,
  TScheduledChat,
} from 'librechat-data-provider';
import type { StreamStatusResponse } from '@librechat/chat';
import type { QueryClient } from '@tanstack/react-query';
import {
  isNotFoundError,
  updateConvoInAllQueries,
  setDocumentTitle,
  findManualConvoTitleInAllQueries,
} from '~/utils';
import { generationProtocolHeaders, withGenerationProtocolQuery } from './protocol';
import { fixedSchedulesEnabled } from '~/components/SidePanel/Schedules/enabled';
import { useGetStartupConfig } from '../Endpoints';

export type { StreamStatusResponse } from '@librechat/chat';

export const streamStatusQueryKey = (conversationId: string) => ['streamStatus', conversationId];

export const fetchStreamStatus = async (conversationId: string): Promise<StreamStatusResponse> => {
  const askedAt = Date.now();
  const status = await request.get<StreamStatusResponse>(
    withGenerationProtocolQuery(
      `${apiBaseUrl()}/api/agents/chat/status/${encodePathSegment(conversationId)}`,
    ),
    { headers: generationProtocolHeaders() },
  );
  return { ...status, askedAt };
};

/**
 * How long until the status is asked for again. The server's `Retry-After` is the shortest wait;
 * the growing one keeps `MAX_RETRIES` tries asking past the 30 seconds after which the server
 * recovers a save that never finished.
 */
const statusRetryDelay = (failures: number, error: unknown): number =>
  Math.max(getRetryAfterDelay(error, 0), getReconnectDelay(failures + 1));

/**
 * Asks again only while the server answers that the conversation is not ready to be read, as it
 * does while it saves a run that just ended. Any other failure is final.
 */
export function useStreamStatus(
  conversationId: string | undefined,
  enabled = true,
  visit?: string,
) {
  const key = streamStatusQueryKey(conversationId || '');
  return useQuery({
    queryKey: visit ? [...key, visit] : key,
    queryFn: () => fetchStreamStatus(conversationId!),
    enabled: !!conversationId && enabled,
    staleTime: 1000,
    ...(visit && { cacheTime: 0 }),
    refetchOnMount: true,
    refetchOnWindowFocus: true,
    retry: (failures, error) => failures < MAX_RETRIES && isServerNotReadyError(error),
    retryDelay: statusRetryDelay,
  });
}

export const genTitleQueryKey = (conversationId: string) => ['genTitle', conversationId] as const;

/** SSE that reports a conversation's pending title once its attempt settles. */
export const titleStreamUrl = (conversationId: string) =>
  `${apiBaseUrl()}/api/convos/${encodePathSegment(conversationId)}/title/stream`;

/** Response type for active jobs query */
export interface ActiveJobsResponse {
  activeJobIds: string[];
  /** Chats paused for this person to answer a request or question. */
  waitingJobIds?: string[];
  /** A helper or background tool is working here independently of the answer. */
  besideJobIds?: string[];
  /** The chats that runs without a stream the page can follow write into, with their ids. */
  answering?: Record<string, string[]>;
  /** Of those runs, the ones that this person can stop from a page. */
  stoppableRunIds?: string[];
}

/** Module-level queue for title generation (survives re-renders).
 * Stores conversationIds that need title generation once their job completes */
const titleQueue = new Set<string>();
const processedTitles = new Set<string>();

/** Conversations whose eager (immediate-mode) title fetch 404'd while the stream
 * was still active. They wait for stream completion before fetching again instead
 * of busy-looping — covers a per-endpoint `final` override under a global
 * `immediate` default. */
const deferredTitles = new Set<string>();

/** Conversations the title stream could not account for: an older server or a stream
 * that kept failing. They poll `/gen_title` instead. */
const polledTitles = new Set<string>();

/** Conversations re-attached after a reload. Polling cannot tell their pending title from no title
 * at all, so when the stream has nothing pending they stop instead of falling back. */
const restoredTitles = new Set<string>();

/** Incremented on an explicit server-signalled retry so any stale stream for the prior turn
 * is closed before opening a fresh listener for the newly admitted attempt. */
const titleGenerations = new Map<string, number>();

/** Conversations whose retry should clear any cached `/gen_title` error from an earlier turn. */
const retryResetQueries = new Set<string>();

/** Stream reconnects before a conversation falls back to `/gen_title`. */
export const TITLE_STREAM_RETRIES = 3;
const TITLE_STREAM_RETRY_MS = 1_000;

/** Listeners to notify when queue changes */
const queueListeners = new Set<() => void>();

/** Queue a conversation for title generation (call when starting new conversation, with
 * `restored` when re-attaching to an untitled one after a reload, or with `retry` when the
 * server admits a title attempt on a later turn). */
export function queueTitleGeneration(
  conversationId: string,
  options?: { restored?: boolean; retry?: boolean },
) {
  if (options?.retry === true) {
    processedTitles.delete(conversationId);
    deferredTitles.delete(conversationId);
    polledTitles.delete(conversationId);
    restoredTitles.delete(conversationId);
    retryResetQueries.add(conversationId);
    titleGenerations.set(conversationId, (titleGenerations.get(conversationId) ?? 0) + 1);
  }
  if (!isTitleGenerationProcessed(conversationId)) {
    /** A chat this page started keeps its polling fallback even if it is re-attached later. */
    if (options?.restored === true && !titleQueue.has(conversationId)) {
      restoredTitles.add(conversationId);
    }
    titleQueue.add(conversationId);
    queueListeners.forEach((listener) => listener());
  }
}

/** Drops all module-level title state; called when a session ends so the next account starts clean. */
export function clearTitleGenerationState() {
  titleQueue.clear();
  processedTitles.clear();
  deferredTitles.clear();
  polledTitles.clear();
  restoredTitles.clear();
  titleGenerations.clear();
  retryResetQueries.clear();
  queueListeners.forEach((listener) => listener());
}

export function isTitleGenerationProcessed(conversationId: string): boolean {
  return processedTitles.has(conversationId);
}

export function markTitleGenerationProcessed(conversationId: string) {
  processedTitles.add(conversationId);
  titleQueue.delete(conversationId);
  deferredTitles.delete(conversationId);
  polledTitles.delete(conversationId);
  restoredTitles.delete(conversationId);
  queueListeners.forEach((listener) => listener());
}

type IncomingTitle = Pick<TConversation, 'title' | 'titleSetByUser' | 'titleRevision'>;

export type TitleAppliedHandler = (conversationId: string, titleState: IncomingTitle) => void;

/** Writes a generated title into every cached copy of the conversation, unless a local
 * rename already owns it, and marks the conversation's title as delivered. */
function applyGeneratedTitle(
  queryClient: QueryClient,
  conversationId: string,
  incoming: IncomingTitle,
  onTitle?: TitleAppliedHandler,
) {
  const titleState =
    findManualConvoTitleInAllQueries(queryClient, conversationId, incoming) ?? incoming;
  const applyTitle = (convo: TConversation): TConversation => ({ ...convo, ...titleState });
  queryClient.setQueryData<TConversation>([QueryKeys.conversation, conversationId], (convo) =>
    convo ? applyTitle(convo) : convo,
  );
  updateConvoInAllQueries(queryClient, conversationId, applyTitle);
  onTitle?.(conversationId, titleState);
  const title =
    queryClient.getQueryData<TConversation>([QueryKeys.conversation, conversationId])?.title ??
    titleState.title;
  // Only update document title if this conversation is currently active
  if (window.location.pathname.includes(conversationId)) {
    setDocumentTitle(title);
  }
  markTitleGenerationProcessed(conversationId);
}

/**
 * Holds one title stream per queued conversation while its title is pending. The server
 * answers when the attempt settles, however long after the chat stream closed; a stream that
 * reports nothing pending, a server without the route, or repeated failures fall back to
 * `/gen_title` polling for that conversation.
 */
function useTitleStreams(
  enabled: boolean,
  transport: ChatTransport | null,
  version: number,
  onTitle?: TitleAppliedHandler,
) {
  const queryClient = useQueryClient();
  const streams = useRef(new Map<string, { controller: AbortController; generation: number }>());
  const transportRef = useRef(transport);
  transportRef.current = transport;
  const onTitleRef = useRef(onTitle);
  onTitleRef.current = onTitle;
  const live = enabled && transport != null;

  useEffect(() => {
    if (!live) {
      return;
    }
    /** A local rename, a poll, or a retry superseded these; close their old streams first. */
    for (const [conversationId, entry] of streams.current) {
      const generation = titleGenerations.get(conversationId) ?? 0;
      if (processedTitles.has(conversationId) || entry.generation !== generation) {
        entry.controller.abort();
        streams.current.delete(conversationId);
      }
    }
    for (const conversationId of titleQueue) {
      if (
        processedTitles.has(conversationId) ||
        polledTitles.has(conversationId) ||
        streams.current.has(conversationId)
      ) {
        continue;
      }
      const controller = new AbortController();
      const generation = titleGenerations.get(conversationId) ?? 0;
      streams.current.set(conversationId, { controller, generation });
      let failures = 0;
      let retry: ReturnType<typeof setTimeout> | undefined;
      const close = () => {
        if (retry != null) {
          clearTimeout(retry);
        }
        controller.abort();
        if (streams.current.get(conversationId)?.controller === controller) {
          streams.current.delete(conversationId);
        }
      };
      const poll = () => {
        close();
        if (restoredTitles.has(conversationId)) {
          markTitleGenerationProcessed(conversationId);
          return;
        }
        polledTitles.add(conversationId);
        queueListeners.forEach((listener) => listener());
      };
      const onEvent = (event: ChatEvent) => {
        if (controller.signal.aborted) {
          return;
        }
        if (event.type === 'title') {
          const data = event.data.data;
          if (data?.conversationId === conversationId && data.title != null) {
            applyGeneratedTitle(
              queryClient,
              conversationId,
              {
                title: data.title,
                titleSetByUser: data.titleSetByUser,
                titleRevision: data.titleRevision,
              },
              onTitleRef.current,
            );
          }
          return;
        }
        if (event.type === 'final') {
          if (event.data.titleSettled === true) {
            close();
            markTitleGenerationProcessed(conversationId);
          } else {
            poll();
          }
          return;
        }
        if (event.type !== 'error') {
          return;
        }
        if (event.status === 404 || failures >= TITLE_STREAM_RETRIES) {
          poll();
          return;
        }
        failures += 1;
        retry = setTimeout(connect, TITLE_STREAM_RETRY_MS * 2 ** (failures - 1));
      };
      /** A retry that fires after the stream was closed elsewhere finds the signal aborted. */
      const connect = () => {
        retry = undefined;
        const current = transportRef.current;
        if (controller.signal.aborted) {
          return;
        }
        if (current == null) {
          poll();
          return;
        }
        current.reconnectToStream(
          { url: titleStreamUrl(conversationId) },
          { signal: controller.signal, onEvent },
        );
      };
      connect();
    }
  }, [live, version, queryClient]);

  useEffect(() => {
    const open = streams.current;
    if (live) {
      return;
    }
    open.forEach(({ controller }) => controller.abort());
    open.clear();
  }, [live]);

  useEffect(() => {
    const open = streams.current;
    return () => {
      open.forEach(({ controller }) => controller.abort());
      open.clear();
    };
  }, []);
}

/**
 * Hook to process the title generation queue.
 *
 * Timing is driven by the server's effective default (`titleGenerationTiming`):
 * - `immediate` (default): fetch the title in parallel with the active stream so
 *   it appears while the response is still streaming.
 * - `final` (legacy): fetch only after the stream completes.
 *
 * With a signed-in `transport`, a queued conversation first waits on its title stream, which
 * delivers the title whenever its attempt settles. Polling is the fallback: the title query
 * retries on 404 (server still generating) so a transient not-ready response is never treated
 * as final (#13318).
 * Place this high in the component tree (e.g., Nav.tsx).
 */
export function useTitleGeneration(
  enabled = true,
  transport: ChatTransport | null = null,
  onTitle?: TitleAppliedHandler,
) {
  const queryClient = useQueryClient();
  const onTitleRef = useRef(onTitle);
  onTitleRef.current = onTitle;
  const { data: startupConfig } = useGetStartupConfig();
  /** Defaults to immediate until startup config loads. */
  const timing = startupConfig?.titleGenerationTiming ?? 'immediate';

  const [queueVersion, setQueueVersion] = useState(0);
  const [readyToFetch, setReadyToFetch] = useState<string[]>([]);

  const { data: activeJobsData } = useActiveJobs(enabled);
  const activeJobIds = useMemo(
    () => activeJobsData?.activeJobIds ?? [],
    [activeJobsData?.activeJobIds],
  );

  useEffect(() => {
    const listener = () => setQueueVersion((v) => v + 1);
    queueListeners.add(listener);
    return () => {
      queueListeners.delete(listener);
    };
  }, []);

  const streamed = enabled && transport != null;
  useTitleStreams(enabled, transport, queueVersion, onTitle);

  useEffect(() => {
    if (retryResetQueries.size === 0) {
      return;
    }
    const resetIds = [...retryResetQueries];
    retryResetQueries.clear();
    for (const id of resetIds) {
      queryClient.removeQueries(genTitleQueryKey(id));
    }
    setReadyToFetch((prev) => {
      const next = prev.filter((id) => !resetIds.includes(id));
      return next.length === prev.length ? prev : next;
    });
  }, [queueVersion, queryClient]);

  useEffect(() => {
    const activeSet = new Set(activeJobIds);
    const eligible: string[] = [];

    for (const conversationId of titleQueue) {
      if (processedTitles.has(conversationId)) {
        continue;
      }
      if (streamed && !polledTitles.has(conversationId)) {
        continue;
      }
      const eager = timing === 'immediate' && !deferredTitles.has(conversationId);
      if (eager || !activeSet.has(conversationId)) {
        eligible.push(conversationId);
      }
    }

    if (eligible.length > 0) {
      setReadyToFetch((prev) => [...new Set([...prev, ...eligible])]);
    }
  }, [activeJobIds, queueVersion, timing, streamed]);

  useEffect(() => {
    setReadyToFetch((prev) => {
      const next = prev.filter((id) => !processedTitles.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [queueVersion]);

  // Fetch titles for ready conversations.
  const titleQueries = useQueries({
    queries: readyToFetch.map((conversationId) => ({
      queryKey: genTitleQueryKey(conversationId),
      queryFn: () => dataService.genTitle({ conversationId }),
      // Gate on `enabled` so no /gen_title request fires while unauthenticated
      // (e.g. after logout) even if the module-level queue still holds IDs.
      enabled,
      staleTime: Infinity,
      /** Retry only on 404 (title still generating server-side) so a transient
       * not-ready response is never treated as final. All other errors are
       * terminal. Bounded retry adapted from PR #13329. */
      retry: (failureCount: number, error: unknown) => isNotFoundError(error) && failureCount < 3,
      retryDelay: () => 5_000,
    })),
  });

  useEffect(() => {
    const activeSet = new Set(activeJobIds);
    titleQueries.forEach((titleQuery, index) => {
      const conversationId = readyToFetch[index];
      if (!conversationId || processedTitles.has(conversationId)) {
        return;
      }

      if (titleQuery.isSuccess && titleQuery.data) {
        applyGeneratedTitle(queryClient, conversationId, titleQuery.data, onTitleRef.current);
        setReadyToFetch((prev) => prev.filter((id) => id !== conversationId));
      } else if (titleQuery.isError) {
        // Retries are exhausted here (the query only retries on 404). A title may
        // still be generated *after* the stream completes (final mode generates
        // only once the response ends), so don't treat the first 404 as final —
        // guarantee one fresh, full-budget fetch cycle that runs post-completion.
        if (activeSet.has(conversationId)) {
          // Failed while still streaming: drop and clear so the completion
          // transition re-promotes a fresh fetch (instead of busy-looping).
          deferredTitles.add(conversationId);
          queryClient.removeQueries(genTitleQueryKey(conversationId));
          setReadyToFetch((prev) => prev.filter((id) => id !== conversationId));
        } else if (!deferredTitles.has(conversationId)) {
          // First failure at/after completion without a prior deferral: grant one
          // fresh cycle. Polling has stopped (no re-promotion), so reset the query
          // in place — `resetQueries` refetches active observers with a fresh retry
          // budget, unlike `removeQueries`, which leaves the observer in error state.
          deferredTitles.add(conversationId);
          queryClient.resetQueries(genTitleQueryKey(conversationId));
        } else {
          // The post-completion fetch also failed — the title is genuinely absent.
          markTitleGenerationProcessed(conversationId);
          setReadyToFetch((prev) => prev.filter((id) => id !== conversationId));
        }
      }
    });
  }, [titleQueries, readyToFetch, queryClient, activeJobIds]);
}

/**
 * React Query hook for active job IDs.
 * - Polls while jobs are active
 * - Shows generation indicators in conversation list
 */
export const ACTIVE_JOBS_POLL_MS = 5_000;
/**
 * How long to keep asking after the last job this client knew about ended.
 *
 * Fallback only, for a successor nothing local predicts — a background-tool
 * continuation, say. A queued turn is known in advance and reports itself
 * through `expectsSuccessor`, which needs no window at all.
 *
 * A successor the server admits for itself starts as part of terminalizing the
 * run before it. But finishing a run also empties this list, partly because
 * the client removes its own job optimistically the moment `FINAL` lands.
 * Stopping the poll on an empty list therefore goes quiet at exactly the
 * moment a successor appears, and with the tab already focused there is no
 * focus refetch to recover: the pane waits for a reload.
 */
export { ACTIVE_JOBS_SUCCESSOR_GRACE_MS };

/** Module-scoped rather than per-observer: this is one shared query, and a
 *  component mounting mid-handover should inherit the grace, not restart it. */
let lastListedActiveJobsAt = 0;

/** @internal Test seam — the grace window is wall-clock state. */
export function resetActiveJobsGrace(): void {
  lastListedActiveJobsAt = 0;
}

/**
 * A generation was just observed live by some other means — a pane attached to
 * the run a queued turn produced — without the list ever reporting it, because
 * the run started and finished between two polls. The list's own notion of
 * "recently active" is therefore stale, and an unpredicted successor after
 * that run (a background-tool continuation) would find no poll left to notice
 * it. Restart the handover window from this observation instead.
 */
export function extendActiveJobsGrace(): void {
  lastListedActiveJobsAt = Date.now();
}

/**
 * How long an open chat asks for a run that is due and does not start. A server that is busy
 * starts it later than that; returning to the tab finds its answer then.
 */
export const SCHEDULED_START_WAIT_MS = 10 * 60_000;

const scheduledChatKey = (conversationId: string | null) => [
  QueryKeys.scheduledChat,
  conversationId,
];

/** By the address: the first active-jobs request leaves before the chat has rendered. */
function openChat(): string | null {
  const id = /\/c\/([^/]+)$/.exec(window.location.pathname)?.[1];
  return id == null || id === Constants.NEW_CONVO ? null : id;
}

/** Whether a planned run should be starting now, or is going on. */
function isRunDue(plan?: TScheduledChat): boolean {
  if (plan?.nextRunAt == null || plan.running) {
    return plan?.running === true;
  }
  const late = Date.now() - new Date(plan.nextRunAt).getTime();
  return late >= 0 && late < SCHEDULED_START_WAIT_MS;
}

function isOpenChatDue(queryClient: QueryClient): boolean {
  const chat = openChat();
  return chat != null && isRunDue(queryClient.getQueryData(scheduledChatKey(chat)));
}

function isPlanUnknown(queryClient: QueryClient, conversationId: string): boolean {
  const state = queryClient.getQueryState(scheduledChatKey(conversationId));
  return state?.data == null || state.isInvalidated;
}

/** Has the next active-jobs request ask what schedules plan for the open chat. */
export function expireScheduledChats(queryClient: QueryClient): void {
  void queryClient.invalidateQueries([QueryKeys.scheduledChat], { refetchType: 'none' });
}

/**
 * Asks what schedules plan for the open chat, unless that is known. Joins the active-jobs request
 * that is on its way; while jobs are polled, the next poll asks.
 */
export async function askScheduledChat(
  queryClient: QueryClient,
  conversationId: string,
): Promise<void> {
  const jobs = [QueryKeys.activeJobs];
  /** Twice at most: the request it joined may have left before the question came up. */
  for (let tries = 0; tries < 2 && isPlanUnknown(queryClient, conversationId); tries += 1) {
    if (queryClient.getQueryData<ActiveJobsResponse>(jobs)?.activeJobIds.length) {
      return;
    }
    await queryClient.refetchQueries(jobs, {}, { cancelRefetch: false });
  }
}

/**
 * After a schedule was changed or started here, asks anew if it continues the open chat. A
 * request already on its way may carry the earlier plan, so it is replaced.
 */
export function refreshScheduledChat(
  queryClient: QueryClient,
  targets: Array<string | undefined>,
): void {
  const chat = openChat();
  if (chat == null || !targets.includes(chat)) {
    return;
  }
  expireScheduledChats(queryClient);
  void queryClient.refetchQueries([QueryKeys.activeJobs]);
}

/**
 * The running generations. The question about the open chat goes along only when its answer is
 * not known, may have changed, or a run is due, so that an ordinary poll costs what it did.
 */
async function readActiveJobs(
  queryClient: QueryClient,
  schedules: boolean,
): Promise<ActiveJobsResponse> {
  const chat = schedules ? openChat() : null;
  if (chat == null || !(isPlanUnknown(queryClient, chat) || isOpenChatDue(queryClient))) {
    return dataService.getActiveJobs();
  }
  const { scheduled, ...jobs } = await dataService.getActiveJobs({ scheduled: chat });
  /** Without an answer the server could not read it: what was known stands. */
  queryClient.setQueryData<TScheduledChat>(
    scheduledChatKey(chat),
    (known) => scheduled ?? known ?? {},
  );
  return jobs;
}

/** What schedules plan for a chat, as the active-jobs request last heard. */
export function useScheduledChat(conversationId: string | null): TScheduledChat | undefined {
  return useQuery<TScheduledChat>({
    queryKey: scheduledChatKey(conversationId),
    enabled: false,
  }).data;
}

/** Whether a run with no stream for the page writes into the chat, as the last answer listed it. */
export function useIsAnswering(conversationId?: string | null): boolean {
  const { data } = useQuery<ActiveJobsResponse, unknown, boolean>({
    queryKey: [QueryKeys.activeJobs],
    enabled: false,
    select: (jobs) => conversationId != null && jobs.answering?.[conversationId] != null,
  });
  return data === true;
}

/** The run that writes into the chat. Of several, always the same one: they come in no order. */
export function useAnsweringRun(conversationId?: string | null): string | undefined {
  const { data } = useQuery<ActiveJobsResponse, unknown, string | null>({
    queryKey: [QueryKeys.activeJobs],
    enabled: false,
    select: (jobs) =>
      (conversationId != null && jobs.answering?.[conversationId]?.slice().sort().pop()) || null,
  });
  return data ?? undefined;
}

/** Whether the owner can stop this run from the page. */
export function useIsStoppable(run?: string): boolean {
  const { data } = useQuery<ActiveJobsResponse, unknown, boolean>({
    queryKey: [QueryKeys.activeJobs],
    enabled: false,
    select: (jobs) => run != null && jobs.stoppableRunIds?.includes(run) === true,
  });
  return data === true;
}

/** How many chats other than `excludeId` wait for this person's answer, read passively from cache. */
export function useOtherWaitingCount(excludeId?: string): number {
  const { data = 0 } = useQuery<ActiveJobsResponse, unknown, number>({
    queryKey: [QueryKeys.activeJobs],
    enabled: false,
    select: (jobs) => {
      const ids = jobs.waitingJobIds;
      if (ids == null || ids.length === 0) {
        return 0;
      }
      let count = 0;
      for (const id of ids) {
        if (id !== excludeId) {
          count += 1;
        }
      }
      return count;
    },
  });
  return data;
}

export function getActiveJobsRefetchInterval(
  data?: ActiveJobsResponse,
  expectsSuccessor = false,
): number | false {
  /** A run whose job has ended is still among `answering` while its answer is stored. */
  if (
    (data?.activeJobIds?.length ?? 0) > 0 ||
    (data?.waitingJobIds?.length ?? 0) > 0 ||
    (data?.besideJobIds?.length ?? 0) > 0 ||
    Object.keys(data?.answering ?? {}).length > 0
  ) {
    lastListedActiveJobsAt = Date.now();
    return ACTIVE_JOBS_POLL_MS;
  }
  /** A caller that knows the backend owes it a run says so outright, and keeps
   *  listening for as long as that stays true — no guess at how long admission
   *  takes. The window below is only for successors nothing local predicts. */
  if (expectsSuccessor) {
    return ACTIVE_JOBS_POLL_MS;
  }
  return Date.now() - lastListedActiveJobsAt < ACTIVE_JOBS_SUCCESSOR_GRACE_MS
    ? ACTIVE_JOBS_POLL_MS
    : false;
}

/**
 * @param expectsSuccessor Set by a caller holding positive evidence that the
 * backend owes this client a run it will start itself — a queued turn admitted
 * server-side, say. Observers each keep their own interval, so declaring it
 * affects only the caller that knows.
 */
export function useActiveJobs(enabled = true, expectsSuccessor = false) {
  const queryClient = useQueryClient();
  const { data: config } = useGetStartupConfig();
  /** Until the config is here, the server is asked. */
  const schedules = config == null || fixedSchedulesEnabled(config.interface?.schedules);
  return useQuery({
    queryKey: [QueryKeys.activeJobs],
    queryFn: () => readActiveJobs(queryClient, schedules),
    enabled,
    staleTime: 5_000,
    refetchOnMount: true,
    /** Unconditional: the interval is off while nothing is listed, so a run
     *  another client started during the last `staleTime` window would be
     *  invisible until some unrelated refetch, and returning to the tab is
     *  exactly when a pane needs to know whether its history has moved. */
    refetchOnWindowFocus: () => {
      expireScheduledChats(queryClient);
      return 'always';
    },
    refetchInterval: (data?: ActiveJobsResponse) =>
      getActiveJobsRefetchInterval(
        data,
        expectsSuccessor || (schedules && isOpenChatDue(queryClient)),
      ),
    retry: false,
  });
}
