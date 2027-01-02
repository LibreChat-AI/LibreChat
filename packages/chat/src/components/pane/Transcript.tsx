import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useStore } from 'jotai';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, ErrorCard, Spinner, useLocalize } from '@librechat/client';
import { Constants, ErrorTypes, EModelEndpoint, isEphemeralAgentId } from 'librechat-data-provider';
import type { ChatErrorData, TAttachment, TMessage, TPayload } from 'librechat-data-provider';
import type { MutableRefObject, ReactElement, ReactNode } from 'react';
import type { ChatFinishResult, ChatState } from '../../core/chat';
import type { ChatLink, ChatPhase, Outgoing } from './controller';
import type { ChatBackend } from '../../core/transport/backend';
import type { ChatFailureCause } from '../../core/errors/cause';
import type { ChatTurnStart, ChatTurnTrigger } from './events';
import type { SubmittedTurn } from '../../core/turns/prepare';
import type { ChatSubmitResult, TurnResult } from './send';
import type { EventApplierInit } from '../../core/apply';
import type { ChatTrigger } from '../../core/types';
import type { ChatTarget } from './target';
import type { SpecPreset } from './config';
import type { Carried } from './rerun';
import type { Branch } from './branch';
import {
  agentOf,
  branchTurn,
  carry,
  continuation,
  regeneration,
  replyAgent,
  replySender,
} from './rerun';
import { isStartRefusal, parseSSEErrorData, getSSEErrorText } from '../../core/resumable/errors';
import { mergeAttachments, replaceSearchSnapshot } from '../../core/attachments';
import { buildThreadIndex, resolveThreadRows } from '../../core/thread';
import { toStartGenerationError } from '../../core/resumable/start';
import { siblingIdxFamily, siblingKey } from '../../react/thread';
import { withdrawnTurnMessages } from '../../core/turns/prepare';
import { bringsText, failureCode, followReply } from './turns';
import { backendId, messagesKey, statusOf } from './backend';
import { HEADERS_ERROR } from '../../core/transport/headers';
import { causeKeys, causeOf } from '../../core/errors/cause';
import { createToolWriter } from '../../react/stream/tools';
import { stopUnanswered } from '../../core/transport/stop';
import { createEventApplier } from '../../core/apply';
import { agentTarget, targetFields } from './target';
import { readBranch, showBranch } from './branch';
import { erred, landed, reported } from './send';
import { useRetryLoad } from '../../react/retry';
import { Approvals } from './Approvals';
import { Chat } from '../../core/chat';

/** Only the composer follows the tail when Stop reloads the branch. A named parent is fixed. */
type Parent = string | { tail?: string };

export type ChatTranscriptState = {
  messages: TMessage[];
  recovering: boolean;
  /** Whether a reply is running or paused. Unlike `recovering`, it stays `false` while the saved
   *  messages reload, so it turns `true` once per turn. */
  running: boolean;
  /**
   * Sends a turn under `parentMessageId`. A turn that replaces a prompt (an edit sent again)
   * passes that prompt as `source`, so the new one carries its files, skills and quotes.
   * Resolves `false` when the chat could not take a turn now.
   */
  send?: (text: string, parentMessageId: string, source?: Carried) => Promise<boolean>;
  /** The same, saying what came of it and whether the server may have taken it. It resolves when the
   *  reply ends; `told` hears the result as soon as it is known. */
  submit?: (
    text: string,
    parent: Parent,
    source?: Carried,
    told?: (result: TurnResult) => void,
  ) => Promise<TurnResult>;
  /** Regenerates the reply `messageId` names, or the reply to the prompt it names, as a new
   *  branch beside it. Resolves `false` when the chat could not take a turn now. */
  regenerate?: (messageId: string) => Promise<boolean>;
  /** Continues the cut-off reply `messageId` names, as a new branch beside it. Resolves `false`
   *  when the chat could not take a turn now. */
  continue?: (messageId: string) => Promise<boolean>;
  /** Writes fields of a held message, as a saved edit or rating changes it. */
  update?: (messageId: string, fields: Partial<TMessage>) => Promise<void>;
  stop?: () => void;
};

export type ChatTranscriptProps = {
  backend: Pick<ChatBackend, 'loadMessages' | 'reconnectToStream'> &
    Partial<Pick<ChatBackend, 'sendMessages' | 'abort' | 'resume' | 'getStatus'>>;
  agentId?: string;
  /** Non-secret account or tenant session key. Rotate it on identity changes. */
  sessionKey: string;
  conversationId: string;
  children: (state: ChatTranscriptState) => ReactNode;
};

/** Where the panel's turns go, in place of `agentId`. */
export type Route = {
  /** `null` sends nothing. `undefined` while it is not known: a rerun then goes to the agent that
   *  wrote the reply. */
  target: ChatTarget | null | undefined;
  /** The reader's own choice, which a rerun follows even for another agent's reply. */
  picked: boolean;
  /** What the chat last ran against: a run found paused continues on it. */
  stored?: ChatTarget | null;
  /** The name a reply from an endpoint is stored under, shown while it streams. */
  name?: string;
  /** Reads what a target's model spec presets, sent with each turn that goes there. */
  preset?: (spec: string) => Promise<SpecPreset | undefined>;
};

/** What the transcript tells the panel around it. */
export type Watcher = Pick<ChatLink, 'start' | 'follow' | 'lose' | 'end'> & {
  report: (phase: ChatPhase) => void;
  /** A turn is on its way to the server. */
  send: (turn: Outgoing) => void;
  /** What came of the turn sent last, as soon as that is known. */
  settle: (result: TurnResult, named?: Pick<ChatTurnStart, 'turnId' | 'code'>) => void;
  /** A turn sent to this agent failed, which the agent being gone may explain. */
  fail: (agentId: string) => void;
};

type TranscriptProps = ChatTranscriptProps & { route?: Route; watcher?: Watcher };

/** Loads the saved transcript and follows a generation that survived navigation. */
export function ChatTranscript(props: ChatTranscriptProps): ReactElement {
  return <RoutedTranscript {...props} />;
}

/** The transcript as the panel mounts it, with its turns routed and its progress watched. */
export function RoutedTranscript(props: TranscriptProps): ReactElement {
  const { backend, sessionKey, conversationId } = props;
  const key = [backendId(backend), sessionKey, conversationId];
  return <Transcript key={JSON.stringify(key)} {...props} />;
}

const empty: TMessage[] = [];

/** Writes a reply's streamed tokens once per frame, as LibreChat's chat view does. Where the page
 *  has no frames, as in a host's tests, every token writes at once. */
const onFrame =
  typeof requestAnimationFrame === 'undefined'
    ? undefined
    : (flush: () => void) => {
        const frame = requestAnimationFrame(flush);
        return () => cancelAnimationFrame(frame);
      };

function Transcript({
  backend,
  sessionKey,
  conversationId,
  agentId,
  route,
  watcher,
  children,
}: TranscriptProps): ReactElement {
  const localize = useLocalize();
  const query = useQuery({
    queryKey: messagesKey(backend, sessionKey, conversationId),
    queryFn: ({ signal }) => backend.loadMessages(conversationId, signal),
    enabled: conversationId !== Constants.NEW_CONVO,
    cacheTime: 0,
    staleTime: Infinity,
    refetchOnReconnect: false,
    /* A chat started moments ago can still be on its way to storage; one that stays missing is. */
    retry: (failures, error) => failures < (statusOf(error) === 404 ? 2 : 3),
  });
  const initial = conversationId === Constants.NEW_CONVO ? empty : query.data;
  const { refetch: refetchQuery } = query;
  const refetch = useCallback(() => refetchQuery({ cancelRefetch: false }), [refetchQuery]);
  const loadScope = `${backendId(backend) ?? ''}:${sessionKey}:${conversationId}`;
  const loadFailure = useRetryLoad({
    isError: !initial && query.isError,
    error: query.error,
    isFetching: query.isFetching,
    active: !initial,
    scope: loadScope,
    retry: refetch,
  });
  useReport(watcher, initial ? undefined : loadPhase(query.isError ? query.error : undefined));
  if (loadFailure.visible) {
    const cause = causeBehind(loadFailure.error);
    return (
      <Notice>
        <ErrorCard
          className="w-full max-w-md text-start"
          message={localize(cause ? causeKeys[cause] : 'com_ui_conversation_load_error')}
          manualRetryFailed={loadFailure.manualRetryFailed}
          action={loadFailure.action(localize('com_ui_retry'))}
        />
      </Notice>
    );
  }
  if (!initial) {
    return (
      <div className="text-text-primary flex min-h-0 flex-1 items-center justify-center p-6">
        <Spinner />
        <p role="status" className="sr-only">
          {localize('com_ui_loading')}
        </p>
      </div>
    );
  }
  return (
    <Recovery
      backend={backend}
      id={conversationId}
      initial={initial}
      refetch={refetch}
      route={route ?? (agentId ? { target: agentTarget(agentId), picked: true } : undefined)}
      watcher={watcher}
      sessionKey={sessionKey}
    >
      {children}
    </Recovery>
  );
}

const loading: ChatPhase = { status: 'loading', error: null };

/** What a conversation whose saved messages are not here yet is doing. */
function loadPhase(error: unknown): ChatPhase {
  if (error === undefined) {
    return loading;
  }
  const cause = causeBehind(error);
  return {
    status: 'failed',
    error: statusOf(error) === 404 ? 'not_found' : 'unavailable',
    ...(cause && { cause }),
  };
}

/** Reports each change of what the transcript is doing; nothing while the caller has no say. */
function useReport(watcher: Watcher | undefined, phase: ChatPhase | undefined): void {
  const report = watcher?.report;
  const status = phase?.status;
  const error = phase?.error ?? null;
  const cause = phase?.cause;
  useEffect(() => {
    if (report && status) {
      report({ status, error, ...(cause && { cause }) });
    }
  }, [report, status, error, cause]);
}

/**
 * Where a turn goes. The reader's pick takes every turn. Without one, a rerun goes back to the
 * agent that wrote the reply, and a new turn to the route's target. With no route yet, that is the
 * agent the conversation's replies came from.
 */
function choose(
  messages: TMessage[],
  route: Route | undefined,
  messageId?: string,
): ChatTarget | undefined {
  if (route?.target === null) {
    return undefined;
  }
  if (route?.target && route.picked) {
    return route.target;
  }
  const writer =
    messageId == null
      ? undefined
      : agentOf(messages.find((message) => message.messageId === messageId));
  if (writer && writer !== route?.target?.agentId) {
    return agentTarget(writer);
  }
  if (route?.target) {
    return route.target;
  }
  const agent = replyAgent(messages);
  return agent ? agentTarget(agent) : undefined;
}

const UNCONFIRMED: ChatSubmitResult = { accepted: false, code: 'unconfirmed' };
const TAKEN: TurnResult = { accepted: false, code: 'taken' };
const QUIT: TurnResult = { accepted: false, code: 'quit' };
const REFUSED: ChatSubmitResult = { accepted: false, code: 'refused' };
const STOPPED: ChatSubmitResult = { accepted: false, code: 'stopped' };

const GONE: ChatSubmitResult = { accepted: false, code: 'target_unavailable' };

const KINDS: Record<ChatTrigger, ChatTurnTrigger> = {
  'submit-message': 'send',
  'regenerate-message': 'regenerate',
  'continue-message': 'continue',
};

/** What to tell the reader about a chat whose last request failed. A turn the composer or the editor
 *  sent and the server refused is told there, beside its text. */
type Problem = 'lost' | 'rerun';

/** The body of the answer a failed call got, if any. */
function answerOf(error: unknown): unknown {
  if (!(error instanceof Error) || !('response' in error)) {
    return undefined;
  }
  const { response } = error;
  return response != null && typeof response === 'object' && 'data' in response
    ? response.data
    : undefined;
}

/** Why a call failed, when the reader can do something about it. */
const causeBehind = (error: unknown): ChatFailureCause | undefined =>
  causeOf({ status: statusOf(error), code: failureCode(answerOf(error)) });

/** A timeout or a replaced run can follow acceptance. Only give back a definite refusal. */
function refusal(
  error: unknown,
  target: ChatTarget | undefined,
  isNewConversation: boolean,
  cause: ChatFailureCause | undefined,
): ChatSubmitResult {
  if (toStartGenerationError(error)?.hadNetworkRetry) return UNCONFIRMED;
  const status = statusOf(error);
  if (status === undefined) {
    const unsent = error instanceof Error && 'code' in error && error.code === HEADERS_ERROR;
    return unsent ? REFUSED : UNCONFIRMED;
  }
  const data = answerOf(error);
  if (!isStartRefusal({ response: { status, data } }, data, { isNewConversation })) {
    return UNCONFIRMED;
  }
  return status === 404 && target?.agentId
    ? GONE
    : { accepted: false, code: 'refused', ...(cause && { cause }) };
}

/** Whether a turn the server had started ended on its agent being gone. */
function isAgentGone(data: ChatErrorData | null | undefined): boolean {
  const { code, error }: Exclude<ChatErrorData, string> =
    typeof data === 'string' ? { error: data } : (data ?? {});
  return (
    code === ErrorTypes.AGENT_NOT_FOUND ||
    (typeof error === 'string' && error.includes(ErrorTypes.AGENT_NOT_FOUND))
  );
}

type StopState = 'running' | 'stopping' | 'retrying' | 'unconfirmed' | 'ended';

/** A flag read through `useSyncExternalStore`, as the chat is. Set beside a change to the chat, the
 *  two are drawn together; React draws its own state later, so each would draw every row. */
type Flag<T = boolean> = {
  get: () => T;
  set: (next: T) => void;
  subscribe: (listener: () => void) => () => void;
};

function createFlag<T>(initial: T): Flag<T> {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(next) {
      if (next === value) return;
      value = next;
      listeners.forEach((listener) => listener());
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** Stop and history reads can overlap. Each releases only its own hold on the composer. */
function createRefresh() {
  const busy = createFlag(false);
  let pending = 0;
  return {
    get: busy.get,
    subscribe: busy.subscribe,
    begin() {
      pending++;
      busy.set(true);
      return () => busy.set(--pending > 0);
    },
  };
}

function Recovery({
  backend,
  id,
  initial,
  refetch,
  route,
  watcher,
  sessionKey,
  children,
}: Pick<TranscriptProps, 'backend' | 'route' | 'watcher' | 'sessionKey' | 'children'> & {
  id: string;
  initial: TMessage[];
  refetch: () => Promise<{ data?: TMessage[]; isError: boolean; error: unknown }>;
}): ReactElement {
  const client = useQueryClient();
  const store = useStore();
  const tools = useMemo(() => createToolWriter(store), [store]);
  useEffect(() => () => tools.release(), [tools]);
  const [seed] = useState(initial);
  const host = useRef({ route, watcher });
  useEffect(() => {
    host.current = { route, watcher };
  }, [route, watcher]);
  /** What came of the turn sent last. */
  const outcome = useRef<TurnResult>(UNCONFIRMED);
  /** Whoever sent the last turn and waits to hear what came of it: told again when a turn the server
   *  took turns out not to have run. */
  const asked = useRef<((result: TurnResult) => void) | undefined>(undefined);
  /** Tries the last Regenerate or Continue again. */
  const again = useRef<() => void>(() => undefined);
  /** What the next turn carries over from the prompt it replaces, read when it is prepared. */
  const carried = useRef<Carried | undefined>(undefined);
  /** The branch to show again, once the list that holds it is drawn. */
  const restored = useRef<Branch | undefined>(undefined);
  /** Returns true when Stop has also restored the branch for a waiting send. */
  const halt = useRef<() => Promise<boolean | undefined>>(async () => undefined);
  /** In-flight stop settlement awaited by `submit` before reporting the turn's outcome. */
  const halting = useRef<ReturnType<typeof halt.current> | undefined>(undefined);
  const [chat, setChat] = useState<Chat>();
  const [attachments, setAttachments] = useState<ReadonlyMap<string, TAttachment[]>>(
    () => new Map(),
  );
  const [refreshing] = useState(createRefresh);
  const [failed, setFailed] = useState(false);
  const [run] = useState(() => createFlag<StopState>('running'));
  const phase = useSyncExternalStore(run.subscribe, run.get, run.get);
  const [problem, setProblem] = useState<Problem>();
  /** Why the saved messages could not be read again, and why the last turn or attachment failed. */
  const [unread, setUnread] = useState<ChatFailureCause>();
  const [unreadError, setUnreadError] = useState<unknown>();
  const [cause, setCause] = useState<ChatFailureCause>();
  const [retry, setRetry] = useState<() => void>(() => () => undefined);
  useEffect(() => {
    let messages = seed;
    let persisted = seed;
    let disposed = false;
    const lifetime = new AbortController();
    /** Whether it is known what came of the turn sent last. */
    let began = true;
    /** Whether the current turn's HTTP start request has been handed to `backend.sendMessages`. */
    let posted = false;
    /** LibreChat's code for the last failure, if it has one. */
    let code: string | undefined;
    /** What lies behind that failure, if the reader can do something about it. */
    let why: ChatFailureCause | undefined;
    function conclude(result: TurnResult) {
      began = true;
      outcome.current = result;
      // A submit retry already owns the composer's draft. Only the previous
      // turn's callback is still waiting for its final result.
      if (run.get() !== 'retrying') {
        host.current.watcher?.settle(result, { turnId: reply.turnId(), code });
      }
      asked.current?.(result);
    }
    /** A turn the server took before the connection was lost turns out to have run, or not: then its
     *  text is the reader's again. */
    function recall(ran: boolean) {
      if (outcome.current === TAKEN) {
        conclude(ran ? { accepted: true, conversationId: follow.conversationId } : REFUSED);
      }
    }
    /**
     * Takes a turn off the page again when nothing came of it: back to the list from before the
     * click, and the answer that was on show.
     */
    async function withdraw() {
      if (!opened) return;
      const { turn: sent, shown } = opened;
      opened = undefined;
      restored.current = shown;
      await follow.setMessages((current) => {
        const held = new Map(current.map((message) => [message.messageId, message]));
        return withdrawnTurnMessages(sent, current).map(
          (message) => held.get(message.messageId) ?? message,
        );
      });
    }
    function problemOf({ isError }: ChatFinishResult): Problem | undefined {
      if (!isError || outcome.current === QUIT) {
        return undefined;
      }
      const sent = reported(outcome.current);
      if (!attaching && !sent.accepted && sent.code !== 'unconfirmed') {
        return kind === 'regenerate' || kind === 'continue' ? 'rerun' : undefined;
      }
      /* The saved messages are read again after a last frame, and say what went wrong. */
      return receivedTerminal ? undefined : 'lost';
    }
    function begin() {
      identify();
      if (!began) {
        conclude({ accepted: true, conversationId: follow.conversationId });
      }
      recall(true);
    }
    /** The server runs, or has saved, a turn of this chat. A new chat's id alone does not say so: the
     *  server also names one for a first turn it then refuses. */
    function identify() {
      if (follow.conversationId !== Constants.NEW_CONVO) {
        host.current.watcher?.start(
          follow.conversationId,
          foreign ? undefined : turn,
          reply.turnId(),
        );
      }
    }
    async function reconcile(probingReplacement = false, targetId?: string, keepOnError = false) {
      const conversation = targetId ?? follow.conversationId;
      if (disposed || conversation === Constants.NEW_CONVO) return;
      const release = refreshing.begin();
      const owner = opened;
      setFailed(false);
      setUnreadError(undefined);
      try {
        const result = await (conversation === id
          ? refetch()
          : client
              .fetchQuery({
                queryKey: messagesKey(backend, sessionKey, conversation),
                queryFn: () => backend.loadMessages(conversation, lifetime.signal),
                cacheTime: 0,
              })
              .then(
                (data) => ({ data, isError: false, error: undefined }),
                (error: unknown) => ({ data: undefined, isError: true, error }),
              ));
        if (disposed || owner !== opened) return;
        if (result.isError || !result.data) {
          if (persisted.length === 0 && statusOf(result.error) === 404) {
            if (probingReplacement) return true;
            if (mayBeUnsaved || refreshedWithoutStream) {
              await follow.setMessages(persisted);
              if (disposed) return false;
              follow.clearError();
              if (refreshedWithoutStream || (began && mayBeUnsaved)) recall(false);
              return true;
            }
          }
          if (!shows && !keepOnError) await withdraw();
          setUnread(causeBehind(result.error));
          setUnreadError(result.error);
          setFailed(true);
          return false;
        }
        const known = new Set(persisted.map(({ messageId }) => messageId));
        const ran = result.data.some(({ messageId }) => !known.has(messageId));
        persisted = result.data;
        if (persisted.length > 0) {
          if (targetId) follow.adoptConversation(targetId);
          identify();
        }
        /* Nothing new was saved, so the reader is back on the answer they left. */
        if (!ran && opened) restored.current = opened.shown;
        opened = undefined;
        await follow.setMessages(persisted);
        if (disposed) return false;
        /* The saved messages say nothing of a rerun the server turned down, so its notice stays. */
        if (trouble !== 'rerun') follow.clearError();
        if (ran || refreshedWithoutStream || (began && mayBeUnsaved)) recall(ran);
        return true;
      } catch (err) {
        if (!disposed) {
          setUnreadError(err);
          setFailed(true);
        }
      } finally {
        release();
      }
    }
    /**
     * Settles a confirmed stop. Text returns to the composer only when it is
     * certain nothing runs and nothing was saved; otherwise the panel keeps the chat id and
     * leaves the draft out of the box.
     */
    async function settleStopped(stoppedId?: string) {
      if (!stoppedId) {
        await withdraw();
        follow.clearError();
        if (!began || outcome.current === TAKEN) conclude(STOPPED);
        return true;
      }
      mayBeUnsaved = true;
      const ok = await reconcile(false, stoppedId, true);
      if (disposed) return;
      if (ok && persisted.length > 0) {
        follow.adoptConversation(stoppedId);
        identify();
        if (!began || outcome.current === TAKEN) {
          conclude({ accepted: true, conversationId: stoppedId });
        }
      } else if (ok) {
        await withdraw();
        follow.clearError();
        if (!began || outcome.current === TAKEN) conclude(STOPPED);
      } else {
        follow.adoptConversation(stoppedId);
        identify();
        setRetry(() => () => void reconcile(false, stoppedId, true));
        if (!began) conclude(TAKEN);
      }
      return ok;
    }
    const state: ChatState = {
      status: 'ready',
      connection: 'idle',
      error: undefined,
      get messages() {
        return messages;
      },
      replaceMessages(next) {
        messages = next;
      },
    };
    /** The agent the stream names, else the target this turn was sent to. Its earlier replies
     *  carry the name the server will store with this one. */
    const author: NonNullable<EventApplierInit['author']> = (named) => {
      const own = foreign ? undefined : turn;
      const { route } = host.current;
      const sent = own ?? (isEphemeralAgentId(named) ? route?.target : undefined);
      if (sent && sent.agentId == null) {
        const { endpoint, model } = sent;
        const stored = model ? replySender(messages, { endpoint, model }) : undefined;
        return { endpoint, model, sender: route?.name ?? stored };
      }
      const endpoint = EModelEndpoint.agents;
      const model = named ?? own?.agentId;
      return {
        endpoint,
        model,
        sender: model ? replySender(messages, { endpoint, model }) : undefined,
      };
    };
    const applier = createEventApplier({
      schedule: onFrame,
      onEffect: tools.apply,
      author,
      turn: () => (foreign ? undefined : opened?.turn.submission),
      onAttachment({ data, submission }) {
        if (disposed) return;
        const id = data.messageId ?? submission.initialResponse.messageId;
        if (!id) return;
        setAttachments((current) => {
          const next = new Map(current);
          const held = current.get(id) ?? [];
          next.set(id, replaceSearchSnapshot(held, data) ?? mergeAttachments(held, [data]));
          return next;
        });
      },
    });
    let refreshedWithoutStream = false;
    let mayBeUnsaved = false;
    let receivedTerminal = false;
    let followedReplacement = false;
    async function followReplacement() {
      // A successor can end before it saves a first turn. Probe even if its history is absent.
      if (!(await reconcile(true)) || disposed) return;
      foreign = true;
      await follow.resumeStream();
    }
    function retryReplacement() {
      followedReplacement = true;
      void followReplacement();
    }
    /** What the last turn sent from here runs against. */
    let turn: ChatTarget | undefined;
    /** Whether the generation followed is one another client started, which `turn` is not. */
    let foreign = false;
    /** How the last turn sent from here was started. */
    let kind: ChatTurnTrigger = 'send';
    /** The reply that turn writes again, if it does. */
    let replacesId: string | undefined;
    /** The turn drawn last and the branch it left, until it is known what came of it. */
    let opened: { turn: SubmittedTurn; shown: Branch | undefined } | undefined;
    /** What went wrong with the last turn. */
    let trouble: Problem | undefined;
    /** Whether a frame has shown that turn running. */
    let shows = false;
    /** Whether the chat last joined a reply, rather than sent a turn. */
    let attaching = false;
    const reply = followReply(
      () => host.current.watcher,
      () => follow.conversationId,
    );
    const follow: Chat = new Chat({
      id,
      state,
      transport: {
        resume: backend.resume?.bind(backend),
        async reconnectToStream(request) {
          applier.reset();
          mayBeUnsaved = false;
          receivedTerminal = false;
          refreshedWithoutStream = false;
          attaching = true;
          why = undefined;
          setCause(undefined);
          const stream = await backend.reconnectToStream(request).catch((error: unknown) => {
            why = causeBehind(error);
            throw error;
          });
          refreshedWithoutStream = !stream && !request.abortSignal?.aborted;
          if (stream && !disposed) reply.join(stream);
          if (refreshedWithoutStream) {
            run.set('ended');
            reply.leave(true);
            reply.clear();
            await reconcile();
          }
          return stream;
        },
        async sendMessages(request) {
          if (!backend.sendMessages) throw new Error('Transcript cannot send messages');
          applier.reset();
          mayBeUnsaved = false;
          receivedTerminal = false;
          refreshedWithoutStream = false;
          began = false;
          run.set('running');
          posted = false;
          why = undefined;
          setFailed(false);
          setUnread(undefined);
          setUnreadError(undefined);
          setCause(undefined);
          outcome.current = UNCONFIRMED;
          const sentAt = Date.now();
          if (turn) {
            host.current.watcher?.send({
              trigger: kind,
              target: turn,
              ...(replacesId !== undefined && { replacesId }),
            });
          }
          /* Read once the turn is on the page: a config that still loads would hold that up. */
          const preset = turn?.spec ? await host.current.route?.preset?.(turn.spec) : undefined;
          lifetime.signal.throwIfAborted();
          request.abortSignal?.throwIfAborted();
          const payload = { ...preset, ...request.payload };
          posted = true;
          const started = backend.sendMessages({ ...request, payload });
          const result = await started.catch((error: unknown) => {
            if (!disposed && !request.abortSignal?.aborted) {
              const answer = answerOf(error);
              const sse = typeof answer === 'string' ? parseSSEErrorData(answer) : null;
              code = failureCode(sse == null ? answer : (getSSEErrorText(sse) ?? sse));
              why = causeOf({ status: statusOf(error), code });
              outcome.current = refusal(
                error,
                turn,
                follow.conversationId === Constants.NEW_CONVO,
                why,
              );
            }
            throw error;
          });
          if (disposed || request.abortSignal?.aborted) return result;
          /* A start the server answered is not yet a turn that runs: the first frame says so, and
               one that never arrives leaves it open. */
          if (result.status === 'replaced') {
            conclude(REFUSED);
          } else if (result.status === 'settled') {
            outcome.current = { accepted: true, conversationId: result.conversationId };
          } else {
            outcome.current = TAKEN;
            reply.join(result.stream, sentAt);
          }
          foreign =
            result.status === 'replaced' ||
            (result.status === 'stream' && result.stream.resumed === true);
          /* Another turn runs in place of this one, on the list as it was. */
          if (foreign) await withdraw();
          return result;
        },
        abort(request, options) {
          if (
            request.chatId === Constants.NEW_CONVO &&
            request.streamId == null &&
            request.clientRequestId != null &&
            !posted
          ) {
            return Promise.resolve({ success: true, fenced: true });
          }
          if (!backend.abort)
            return Promise.reject(new Error('Transcript cannot stop a generation'));
          const answer = backend.abort(request, options);
          reply.stop(answer);
          return answer;
        },
      },
      prepareRequest({ chatId, input, trigger, messageId, messages }) {
        const { route } = host.current;
        const chosen = choose(messages, route, messageId);
        if (!chosen) throw new Error('No target selected');
        turn = chosen;
        foreign = false;
        const source = carried.current;
        kind = source ? 'edit' : KINDS[trigger];
        replacesId = kind === 'regenerate' ? messageId : undefined;
        reply.leave();
        reply.clear();
        code = undefined;
        attaching = false;
        carried.current = undefined;
        opened = undefined;
        trouble = undefined;
        shows = false;
        const branch = (
          from: Omit<Parameters<typeof branchTurn>[0], 'author' | 'messages' | 'conversationId'>,
        ) => {
          const { submission, messages: list } = branchTurn({
            ...from,
            messages,
            author: author(),
            conversationId: chatId,
          });
          const parentId = from.promptId ?? from.parentMessageId;
          opened = {
            turn: { submission, messages: list },
            shown: readBranch(store, messages, parentId, id),
          };
          return { submission, messages: list };
        };
        const base: TPayload = {
          ...targetFields(chosen),
          conversationId: chatId === Constants.NEW_CONVO ? null : chatId,
          isContinued: false,
          isTemporary: false,
        };
        if (trigger !== 'submit-message') {
          const replay = trigger === 'continue-message' ? continuation : regeneration;
          const rerun = replay(messages, messageId);
          if (!rerun) throw new Error('No prompt to replay');
          const { prompt, reply: written, fields } = rerun;
          const { submission, messages: list } = branch({
            text: prompt.text,
            source: prompt,
            reply: written,
            promptId: prompt.messageId,
            parentMessageId: prompt.parentMessageId ?? Constants.NO_PARENT,
            continued: trigger === 'continue-message',
          });
          return {
            payload: { ...base, ...fields },
            messages: list,
            responseMessageId: submission.initialResponse?.messageId,
          };
        }
        if (!input) throw new Error('No turn to send');
        const text = input.parts.map((part) => part.text).join('');
        const parentMessageId = input.metadata?.parentMessageId ?? Constants.NO_PARENT;
        const payload: TPayload = { ...base, ...(source && carry(source)), parentMessageId, text };
        const { submission, messages: list } = branch({
          text,
          source: source ?? {},
          parentMessageId,
        });
        const { messageId: promptId } = submission.userMessage;
        return {
          /* The server saves the prompt under the id it is shown with, so its row stays. */
          payload: {
            ...payload,
            messageId: promptId,
            overrideUserMessageId: `${promptId}${Constants.COMMON_DIVIDER}0`,
            ...(submission.clientRequestId && { clientRequestId: submission.clientRequestId }),
          },
          messages: list,
          responseMessageId: submission.initialResponse?.messageId,
        };
      },
      resumeSelection() {
        const agentId = follow.pendingAction?.resumeAgentId;
        const { route } = host.current;
        const ran = (foreign ? undefined : turn) ?? route?.stored ?? route?.target;
        if (agentId && !isEphemeralAgentId(agentId) && agentId !== ran?.agentId) {
          return targetFields(agentTarget(agentId));
        }
        const fields = ran ? targetFields(ran) : { endpoint: EModelEndpoint.agents };
        return agentId ? { ...fields, agent_id: agentId } : fields;
      },
      applyEvent(event, context) {
        const before = context.messages;
        applier.applyEvent(event, context);
        const parentId =
          opened?.turn.submission.isContinued === true
            ? opened.turn.submission.initialResponse?.parentMessageId
            : undefined;
        if (
          parentId &&
          context.messages !== before &&
          context.messages.some(
            (m) =>
              !m.isCreatedByUser &&
              m.parentMessageId === parentId &&
              !before.some((prev) => prev.messageId === m.messageId),
          )
        ) {
          store.set(siblingIdxFamily(siblingKey(parentId)), 0);
        }
      },
      onEvent(event) {
        if (event.type === 'created') {
          reply.name(event.data.turn?.responseMessageId);
        } else if (event.type === 'sync') {
          tools.prune();
          reply.name(event.data.resumeState?.responseMessageId);
        }
        if (bringsText(event, kind !== 'continue')) {
          reply.text();
        }
        if (event.type === 'created' || event.type === 'sync') {
          shows = true;
          begin();
        } else if (event.type === 'final') {
          if (event.data.earlyAbort !== true) {
            begin();
          } else if (!began) {
            /* Stopped before the server kept anything of it: the text is the reader's again, and no
               reply is left to tell the ending of. */
            conclude(STOPPED);
            reply.clear();
          }
          /* Nothing of it was kept, so it has no place in the list, even for a moment. */
          if (event.data.earlyAbort === true) shows = false;
          receivedTerminal = true;
          code = failureCode(event.data.error);
          why = causeOf({ code });
          mayBeUnsaved =
            event.data.earlyAbort === true ||
            (event.data.reconcile === true && event.data.reconcileReason !== 'generation_replaced');
        } else if (event.type === 'error' && event.status != null) {
          why = causeOf({ status: event.status });
        } else if (event.type === 'error') {
          /* Started, then refused before it ran: nothing is saved, so the composer keeps the text. */
          code = failureCode(event.data);
          why = causeOf({ code });
          if (!began) {
            const refused = { ...REFUSED, ...(why && { cause: why }) };
            conclude(turn?.agentId && isAgentGone(event.data) ? GONE : refused);
            reply.clear();
          }
          receivedTerminal = true;
          mayBeUnsaved = true;
        }
      },
      onFinish(result) {
        const { isAbort, isSettled, isDisconnect, isError, reconcileReason } = result;
        /* A run can end with no last frame. Words still waiting on a page frame are drawn now, so
           they cannot land later on top of the saved reply. */
        applier.flush();
        tools.reset();
        const isNewChat = follow.conversationId === Constants.NEW_CONVO;
        const stopping = run.get() === 'stopping' || run.get() === 'unconfirmed';
        if (
          run.get() === 'retrying' ||
          (isNewChat &&
            !shows &&
            !receivedTerminal &&
            !isError &&
            (isAbort || (stopping && isSettled && result.conversationId)))
        ) {
          reply.end(result, receivedTerminal, code);
          trouble = undefined;
          setProblem(undefined);
          setCause(undefined);
          /* If `halt.current` is running, it calls `settleStopped` right after `stop()`.
             Otherwise a deferred stop (older server 404 -> stopped on start) ended the turn here. */
          if (!halting.current) {
            run.set('ended');
            const settling = settleStopped(result.conversationId).finally(() => {
              if (halting.current === settling) halting.current = undefined;
            });
            halting.current = settling;
          }
          return;
        }
        const refused =
          !outcome.current.accepted &&
          (outcome.current.code === 'refused' || outcome.current.code === 'target_unavailable');
        if (receivedTerminal || refused || !isError || isSettled) run.set('ended');
        const unconfirmedStop = isError && outcome.current === UNCONFIRMED && stopping && isNewChat;
        /* A settled start ran without a frame, and its answer is read below. */
        if (!shows && !isSettled && !unconfirmedStop) void withdraw();
        if (!began) {
          if (outcome.current.accepted) identify();
          if (unconfirmedStop) {
            /* Stop was never confirmed and the start is unconfirmed: never return the text. */
            outcome.current = TAKEN;
            run.set('unconfirmed');
          } else if (stopping && outcome.current === UNCONFIRMED) {
            /* Saved chat stopped before server answer: keep dev behavior. */
            outcome.current = QUIT;
          }
          conclude(outcome.current);
        }
        reply.end(result, receivedTerminal, code);
        trouble = unconfirmedStop ? undefined : problemOf(result);
        setProblem(trouble);
        setCause(isError ? why : undefined);
        if (isError && !isDisconnect && !foreign && turn?.agentId) {
          host.current.watcher?.fail(turn.agentId);
        }
        if (reconcileReason === 'generation_replaced') {
          setRetry(() => retryReplacement);
          if (!followedReplacement) {
            followedReplacement = true;
            void followReplacement();
          } else {
            void reconcile().then(() => {
              if (!disposed) setFailed(true);
            });
          }
          return;
        }
        setRetry(() => () => void reconcile());
        if ((isSettled || (receivedTerminal && !isDisconnect)) && !refreshedWithoutStream) {
          void reconcile();
        }
      },
    });
    halt.current = () => {
      if (halting.current) return halting.current;
      const retrying = run.get() === 'retrying';
      if (!retrying) run.set('stopping');
      // A detached Stop publishes onFinish before stop() resolves. The waiting send
      // must own the reload so it cannot race the previous turn's saved messages.
      const settle = retrying || follow.conversationId === Constants.NEW_CONVO;
      const release = refreshing.begin();
      const stopping = (async () => {
        try {
          const result = await follow.stop();
          if (disposed || run.get() === 'ended') return;
          const { abort, getStatus } = backend;
          const chatId = follow.conversationId;
          if (settle) {
            if (result.status !== 'stopped') {
              run.set('unconfirmed');
              return;
            }
            const stoppedId =
              result.conversationId ?? (chatId !== Constants.NEW_CONVO ? chatId : undefined);
            const ready = await settleStopped(stoppedId);
            run.set('ended');
            return ready;
          }
          run.set('ended');
          if (result.status !== 'unaddressable' || !abort || chatId === Constants.NEW_CONVO) return;
          await stopUnanswered(
            { abort: abort.bind(backend), getStatus: getStatus?.bind(backend) },
            { chatId, endpoint: turn?.endpoint ?? EModelEndpoint.agents },
          ).catch(() => undefined);
          await reconcile();
        } catch (error) {
          if (disposed || run.get() === 'ended') return;
          run.set('unconfirmed');
          setCause(causeBehind(error));
        }
      })().finally(() => {
        if (halting.current === stopping) halting.current = undefined;
        release();
      });
      halting.current = stopping;
      return stopping;
    };
    setChat(follow);
    setRetry(() => () => void reconcile());
    if (id !== Constants.NEW_CONVO) void follow.resumeStream();
    return () => {
      reply.leave();
      disposed = true;
      lifetime.abort();
      follow.dispose();
      applier.reset();
      tools.reset();
    };
  }, [backend, client, id, refetch, refreshing, run, seed, sessionKey, store, tools]);
  /** The same functions for the life of the chat: every row reads them, so new ones would
   *  re-render the whole thread. */
  const controls = useMemo(() => {
    if (!chat) {
      return undefined;
    }
    const idle = (messageId?: string) =>
      choose(chat.messages, host.current.route, messageId) != null &&
      !refreshing.get() &&
      chat.connection === 'idle' &&
      chat.status !== 'submitted' &&
      !chat.pendingAction;
    const submit = async (
      text: string,
      parent: Parent,
      source?: Carried,
      told?: (result: TurnResult) => void,
    ): Promise<TurnResult> => {
      const busy = (): ChatSubmitResult => {
        const result: ChatSubmitResult = { accepted: false, code: 'busy' };
        told?.(result);
        return result;
      };
      if (!idle() || halting.current) return busy();
      let parentMessageId =
        typeof parent === 'string' ? parent : (parent.tail ?? Constants.NO_PARENT);
      if (run.get() === 'unconfirmed') {
        run.set('retrying');
        const ready = await halt.current();
        if (!ready || !idle()) return busy();
        if (typeof parent !== 'string') {
          const rows = resolveThreadRows(
            buildThreadIndex(chat.messages),
            siblingKey(id),
            (key) => store.get(siblingIdxFamily(key)),
            null,
          );
          parentMessageId = rows[rows.length - 1]?.message.messageId ?? Constants.NO_PARENT;
        } else if (
          parent !== Constants.NO_PARENT &&
          !chat.messages.some((row) => row.messageId === parent)
        ) {
          return busy();
        }
      }
      outcome.current = REFUSED;
      carried.current = source;
      asked.current = told;
      await chat.sendMessage({ parts: [{ type: 'text', text }], metadata: { parentMessageId } });
      await halting.current;
      const { current: result } = outcome;
      /* Of a turn the server took, the answer may still come. */
      if (asked.current === told && result !== TAKEN) {
        asked.current = undefined;
      }
      told?.(result);
      return result;
    };
    const regenerate = async (messageId: string): Promise<boolean> => {
      if (!idle(messageId)) {
        return false;
      }
      outcome.current = REFUSED;
      asked.current = undefined;
      again.current = () => void regenerate(messageId);
      await chat.regenerate({ messageId });
      return landed(outcome.current);
    };
    const proceed = async (messageId: string): Promise<boolean> => {
      if (!idle(messageId)) {
        return false;
      }
      outcome.current = REFUSED;
      asked.current = undefined;
      again.current = () => void proceed(messageId);
      await chat.continue({ messageId });
      return landed(outcome.current);
    };
    return {
      submit,
      send: async (text: string, parentMessageId: string, source?: Carried): Promise<boolean> =>
        !erred(await submit(text, parentMessageId, source)),
      regenerate,
      proceed,
      update: (messageId: string, fields: Partial<TMessage>) =>
        chat.setMessages((current) =>
          current.map((message) =>
            message.messageId === messageId ? { ...message, ...fields } : message,
          ),
        ),
      stop: () => void halt.current().catch(() => undefined),
    };
  }, [chat, id, refreshing, run, store]);
  /* The same tree before the chat is there as after: another one would mount every row twice. */
  return (
    <Live
      id={id}
      chat={chat}
      restored={restored}
      initial={initial}
      attachments={attachments}
      refreshing={refreshing}
      failed={failed}
      stopFailed={phase === 'unconfirmed' || phase === 'retrying'}
      unreadError={unreadError}
      problem={problem}
      cause={failed ? unread : cause}
      retry={retry}
      again={again}
      approvals={backend.resume != null}
      watcher={watcher}
      send={backend.sendMessages && controls?.send}
      submit={backend.sendMessages && controls?.submit}
      regenerate={backend.sendMessages && controls?.regenerate}
      proceed={backend.sendMessages && controls?.proceed}
      update={controls?.update}
      stop={backend.abort && controls?.stop}
    >
      {children}
    </Live>
  );
}

/**
 * The messages with the files their replies have streamed so far. A message keeps its copy until
 * it or its files change, so a token re-renders the reply it belongs to and no other row.
 */
function useLiveMessages(
  messages: TMessage[],
  attachments: ReadonlyMap<string, TAttachment[]>,
): TMessage[] {
  const copies = useRef(new WeakMap<TMessage, { live: TAttachment[]; copy: TMessage }>());
  return useMemo(() => {
    if (attachments.size === 0) {
      return messages;
    }
    return messages.map((message) => {
      const live = attachments.get(message.messageId);
      if (!live) {
        return message;
      }
      const held = copies.current.get(message);
      if (held?.live === live) {
        return held.copy;
      }
      const copy = { ...message, attachments: mergeAttachments(message.attachments, live) };
      copies.current.set(message, { live, copy });
      return copy;
    });
  }, [messages, attachments]);
}

const NOTICES: Record<Problem, string> = {
  lost: 'com_ui_chat_connection_lost',
  rerun: 'com_ui_chat_rerun_failed',
};

function Live({
  id,
  chat,
  restored,
  initial,
  attachments,
  refreshing,
  failed,
  stopFailed,
  unreadError,
  problem,
  cause,
  retry,
  again,
  send,
  submit,
  regenerate,
  proceed,
  update,
  approvals,
  watcher,
  stop,
  children,
}: {
  id: string;
  /** Absent for the first draw, which shows the `initial` messages. */
  chat?: Chat;
  restored: MutableRefObject<Branch | undefined>;
  initial: TMessage[];
  watcher?: Watcher;
  attachments: ReadonlyMap<string, TAttachment[]>;
  refreshing: ReturnType<typeof createRefresh>;
  failed: boolean;
  stopFailed: boolean;
  unreadError?: unknown;
  problem?: Problem;
  cause?: ChatFailureCause;
  retry: () => void;
  again: MutableRefObject<() => void>;
  send?: ChatTranscriptState['send'];
  submit?: ChatTranscriptState['submit'];
  regenerate?: ChatTranscriptState['regenerate'];
  proceed?: ChatTranscriptState['continue'];
  update?: ChatTranscriptState['update'];
  approvals: boolean;
  stop?: ChatTranscriptState['stop'];
  children: ChatTranscriptProps['children'];
}): ReactElement {
  const localize = useLocalize();
  const subscribe = useCallback(
    (listener: () => void) => chat?.subscribe(listener) ?? (() => undefined),
    [chat],
  );
  const version = () => chat?.version;
  useSyncExternalStore(subscribe, version, version);
  const reloading = useSyncExternalStore(refreshing.subscribe, refreshing.get, refreshing.get);
  const status = chat?.status;
  const pending = chat?.pendingAction != null;
  const recovering = reloading || chat?.connection !== 'idle' || status === 'submitted' || pending;
  const running = status === 'submitted' || status === 'streaming' || pending;
  const settled: ChatPhase['status'] = recovering ? 'loading' : 'ready';
  const active: ChatPhase['status'] = pending ? 'paused' : 'running';
  useReport(watcher, chat && { status: running ? active : settled, error: null, cause });
  const messages = useLiveMessages(chat?.messages ?? initial, attachments);
  const store = useStore();
  /* After the thread below has drawn the list: it moves to the newest of the messages it finds new,
     and one that came back is new to it. */
  useEffect(() => {
    if (restored.current && showBranch(store, messages, restored.current, id)) {
      restored.current = undefined;
    }
  }, [store, messages, restored, id]);
  const reconcileFailure = useRetryLoad({
    isError: failed,
    error: unreadError,
    isFetching: reloading,
    active: chat != null && !running,
    scope: id,
    retry,
  });
  const content = children({
    messages,
    recovering,
    running,
    send,
    submit,
    regenerate,
    continue: proceed,
    update,
    stop,
  });
  return (
    <>
      {approvals ? <Approvals chat={chat}>{content}</Approvals> : content}
      {chat && reconcileFailure.visible && (
        <Notice>
          <ErrorCard
            className="w-full max-w-md text-start"
            message={localize(cause ? causeKeys[cause] : 'com_ui_conversation_load_error')}
            manualRetryFailed={reconcileFailure.manualRetryFailed}
            action={reconcileFailure.action(localize('com_ui_retry'))}
          />
        </Notice>
      )}
      {chat && !reconcileFailure.visible && stopFailed && (
        <Notice>
          <p role="alert">{localize(cause ? causeKeys[cause] : 'com_ui_chat_stop_failed')}</p>
          {!running && (
            <Button
              type="button"
              disabled={reloading}
              onClick={() => {
                if (chat.conversationId !== Constants.NEW_CONVO) {
                  chat.clearError();
                  void chat.resumeStream();
                } else {
                  stop?.();
                }
              }}
            >
              {localize(
                chat.conversationId !== Constants.NEW_CONVO
                  ? 'com_ui_retry'
                  : 'com_nav_stop_generating',
              )}
            </Button>
          )}
        </Notice>
      )}
      {chat && !reconcileFailure.visible && !stopFailed && status === 'error' && problem && (
        <Notice>
          <p role="alert">{localize(cause ? causeKeys[cause] : NOTICES[problem])}</p>
          <Button
            type="button"
            disabled={recovering}
            onClick={() => {
              chat.clearError();
              if (problem === 'rerun') {
                again.current();
                return;
              }
              void chat.resumeStream();
            }}
          >
            {localize('com_ui_retry')}
          </Button>
        </Notice>
      )}
    </>
  );
}

/** A failure the reader can retry, in the column the conversation would fill. */
function Notice({ children }: { children: ReactNode }): ReactElement {
  return (
    <div className="text-text-primary mx-auto flex w-full max-w-3xl flex-col items-center gap-3 px-4 py-6 text-center text-sm">
      {children}
    </div>
  );
}
