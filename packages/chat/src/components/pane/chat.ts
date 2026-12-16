import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { QueryKeys } from 'librechat-data-provider';
import { useInfiniteQuery, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  ConversationListResponse,
  TConversationDetail,
  TConversation,
  TMessage,
} from 'librechat-data-provider';
import type { UseQueryOptions } from '@tanstack/react-query';
import type { ChatController, ChatLink, ChatView } from './controller';
import type { ChatBackend } from '../../core/transport/backend';
import type { ChatPanelEvent } from './events';
import { backendId, isDenied, messagesKey } from './backend';
import { repliedTarget, storedTarget } from './target';
import { agentKey, useAgentList } from './Agents';
import { linkChat } from './controller';

/** What the server calls a chat until it has generated a title. */
const PLACEHOLDER = 'New Chat';
/** Waits between reads for a new chat's title, which the server writes beside or after the reply.
 *  They match the wait of LibreChat's own title fallback. */
const TITLE_DELAYS = [500, 1000, 2000, 4000, 8000];
/** The same for a chat left before it had one. Its reply can run for minutes yet, and some servers
 *  title a chat only after it, so these go on for some ten minutes. */
const LEFT_DELAYS = [2000, 4000, 8000, 15000, 30000, ...Array<number>(9).fill(60000)];

const titleOf = (
  conversation: Pick<Partial<TConversation>, 'title' | 'titleSetByUser'> | undefined,
): string | null => {
  const title = conversation?.title;
  if (!title || (title === PLACEHOLDER && conversation.titleSetByUser !== true)) {
    return null;
  }
  return title;
};

/** Attaches a mounted panel to its controller, and follows what the controller shows. */
export function useChatLink(
  controller: ChatController,
  sessionKey: string,
  onEvent?: (event: ChatPanelEvent) => void,
  /** Reads how a reply nobody follows any more is doing. */
  ask?: ChatBackend['getStatus'],
  /** Reads the reply it saved. */
  load?: ChatBackend['loadMessage'],
): { link: ChatLink; view: ChatView } {
  const link = useMemo(() => linkChat(controller, sessionKey), [controller, sessionKey]);
  const listener = useRef(onEvent);
  useLayoutEffect(() => {
    listener.current = onEvent;
  }, [onEvent]);
  const view = useSyncExternalStore(link.subscribe, link.getView, link.getView);
  /* In the layout phase, so the transcript below can report from its first effect. */
  useLayoutEffect(() => link.attach((event) => listener.current?.(event)), [link]);
  /* Without a listener nobody hears the answer, so the server is not asked. */
  const wanted = onEvent && ask;
  useLayoutEffect(() => link.watch(wanted, load), [link, wanted, load]);
  /* A page can be closed without the panel going first. */
  useEffect(() => {
    window.addEventListener('pagehide', link.flush);
    document.addEventListener('visibilitychange', link.flush);
    return () => {
      window.removeEventListener('pagehide', link.flush);
      document.removeEventListener('visibilitychange', link.flush);
    };
  }, [link]);
  return { link, view };
}

/** Reads a stored chat, and again after each of `delays` while it has no title. Each `use` keeps a
 *  copy of its own, so a chat that is opened again never draws what was last read while it was left. */
function conversationQuery(
  backend: ChatBackend,
  sessionKey: string,
  id: string | null,
  delays: readonly number[],
  use: 'open' | 'left',
): UseQueryOptions<TConversationDetail | undefined> {
  return {
    queryKey: [QueryKeys.conversation, backendId(backend), sessionKey, id, use],
    queryFn: ({ signal }) =>
      id === null ? undefined : backend.getConversation?.call(backend, id, signal),
    cacheTime: 0,
    staleTime: Infinity,
    retry: (failures, error) => failures < 2 && !isDenied(error),
    /* A read that failed counts too: the chat itself can reach storage after its first reply. */
    refetchInterval: (data, { state }) =>
      titleOf(data) === null
        ? (delays[state.dataUpdateCount + state.errorUpdateCount - 1] ?? false)
        : false,
  };
}

type Reader = {
  backend: ChatBackend;
  sessionKey: string;
  link: ChatLink;
  view: ChatView;
};

/**
 * Tells the controller what the server stores for the chat on screen: the title, and the target
 * its next turn runs against. Where the conversation cannot be read, the history row and the last
 * reply answer for it.
 */
export function useStoredChat({
  backend,
  sessionKey,
  link,
  view,
  onTitle,
}: Reader & {
  /** A chat started here was given its title. */
  onTitle: () => void;
}): void {
  const { seat, snapshot } = view;
  const id = snapshot.conversationId;
  /** Started in this panel, so its target is known and only its title is missing. */
  const fresh = seat.id === null;
  const { getConversation } = backend;
  const wanted =
    id !== null && (!fresh || (snapshot.title === null && snapshot.status === 'ready'));
  const stored = useQuery({
    ...conversationQuery(backend, sessionKey, id, fresh ? TITLE_DELAYS : [], 'open'),
    enabled: wanted && getConversation != null,
  });
  const unread = getConversation == null || stored.isError;
  const replies = useQuery<TMessage[]>({
    queryKey: messagesKey(backend, sessionKey, id),
    enabled: false,
    cacheTime: 0,
  });
  const history = useInfiniteQuery<ConversationListResponse>({
    queryKey: [QueryKeys.allConversations, backendId(backend), sessionKey],
    enabled: false,
    cacheTime: 0,
  });
  const row = useMemo(
    () =>
      history.data?.pages
        .flatMap(({ conversations }) => conversations)
        .find(({ conversationId }) => conversationId === id),
    [history.data, id],
  );
  /** The row may still be on its way, and adds what the replies leave out. */
  const listing = row == null && history.isFetching && history.failureCount === 0;
  const { data: conversation } = stored;
  const { data: messages } = replies;
  useEffect(() => {
    if (id === null) {
      return;
    }
    if (conversation) {
      link.describe(id, {
        title: titleOf(conversation) ?? titleOf(row),
        target: storedTarget(conversation),
      });
      return;
    }
    if (!unread || listing) {
      return;
    }
    link.describe(id, { title: titleOf(row), target: messages && repliedTarget(messages, row) });
  }, [link, id, conversation, unread, listing, messages, row]);
  const titled = fresh && titleOf(conversation) !== null;
  useEffect(() => {
    if (titled) {
      onTitle();
    }
  }, [titled, onTitle]);
}

/**
 * Looks for the title of each chat that was started here and left before it had one, so its history
 * row does not keep the server's placeholder. Nothing else reads a chat that is not open.
 */
export function useLeftTitles({
  backend,
  sessionKey,
  view,
  onTitle,
}: Omit<Reader, 'link'> & {
  /** One of them was given its title. */
  onTitle: () => void;
}): void {
  const [left, setLeft] = useState<readonly string[]>([]);
  /** The chat on screen while it was started here and has no title. */
  const held = useRef<{ key: number; id: string | null }>();
  const { seat, snapshot } = view;
  const untitled = seat.id === null && snapshot.title === null ? snapshot.conversationId : null;
  useEffect(() => {
    const last = held.current;
    held.current = { key: seat.key, id: untitled };
    const id = last?.id;
    if (id && last.key !== seat.key) {
      setLeft((ids) => (ids.includes(id) ? ids : [...ids, id]));
    }
  }, [seat.key, untitled]);
  const readable = backend.getConversation != null;
  const reads = useQueries({
    queries: left.map((id) => ({
      ...conversationQuery(backend, sessionKey, id, LEFT_DELAYS, 'left'),
      enabled: readable,
    })),
  });
  const titled = left.find((_id, index) => titleOf(reads[index]?.data) !== null);
  useEffect(() => {
    if (titled !== undefined) {
      setLeft((ids) => ids.filter((id) => id !== titled));
      onTitle();
    }
  }, [titled, onTitle]);
}

/**
 * Settles whether the reader can use the chosen agent: from the list already loaded, else by
 * reading that agent. Only a refusal counts as gone; on any other failure the agent stays usable
 * and the server decides at the next turn. Returns the same check for a turn that failed.
 */
export function useTargetCheck({ backend, sessionKey, link, view }: Reader): {
  recheck: (agentId: string) => void;
} {
  const client = useQueryClient();
  const { data, failureCount } = useAgentList({ backend, sessionKey });
  const { target, targetStatus } = view.snapshot;
  const agentId = targetStatus === 'resolving' ? target?.agentId : undefined;
  const settled = data != null || failureCount > 0;
  const listed = useMemo(
    () =>
      agentId != null &&
      data?.pages.some((page) => page.data.some((agent) => agent.id === agentId)) === true,
    [data, agentId],
  );
  const check = useCallback(
    (id: string) => {
      const { getAgent } = backend;
      if (!getAgent) {
        link.judge(id, true);
        return;
      }
      client
        .fetchQuery({
          queryKey: agentKey(backend, sessionKey, id),
          queryFn: ({ signal }) => getAgent.call(backend, id, signal),
        })
        .then(
          () => link.judge(id, true),
          (error: unknown) => {
            const gone = isDenied(error);
            link.judge(id, !gone);
            if (gone) {
              void client.invalidateQueries({
                queryKey: [QueryKeys.agents, backendId(backend), sessionKey],
              });
            }
          },
        );
    },
    [backend, client, link, sessionKey],
  );
  useEffect(() => {
    if (agentId == null) {
      return;
    }
    if (listed) {
      link.judge(agentId, true);
    } else if (settled) {
      check(agentId);
    }
  }, [agentId, listed, settled, link, check]);
  return { recheck: check };
}
