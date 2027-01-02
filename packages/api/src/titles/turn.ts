import { Constants, ContentTypes, EModelEndpoint, isFailurePart } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { TFile } from 'librechat-data-provider';
import type { TitleClient, TitleEnvironment, TitleGeneration, TitleRequest } from './generate';
import type { GenerationJobMetadata } from '~/types/stream';
import type { TitleTasks } from './task';
import { AGENT_QUEUED_TURN_EVENT, isOwnQueuedTurn, isTriggered } from '~/agents/chat/origin';
import { getConversationWriteContext } from '~/conversations/save';
import { readSessionStartTitle } from '~/agents/sessions/origin';
import { allowsAgentTitle, isTitleBlocked } from './generate';
import { isTemporaryRecord } from '~/conversations/retention';
import { updateChatTurnState } from '~/agents/chat/state';
import { getAttachmentTitleText } from '~/files/context';
import { getOutboundTimeoutMs } from '~/utils/timeouts';
import { isDiscordAsk } from '~/channels/discord/ask';
import { resolveTitleSource } from './run';
import { hasTitle } from './task';

/** The stored conversation fields a title retry decision inspects. */
export type TurnTitleConversation = {
  title?: string | null;
  titleSetByUser?: boolean;
  titleDue?: boolean;
  isTemporary?: boolean;
  expiredAt?: Date | string | null;
  subagentThread?: unknown;
};

type ReplyPart = { type?: string; error?: unknown; text?: unknown } | null | undefined;

/** The chat request fields a turn's title reads. */
export type TurnTitleRequest = TitleRequest & {
  user?: { id?: string; tenantId?: string | null };
  body?: TitleRequest['body'] & {
    text?: string;
    files?: TFile[] | null;
    compact?: boolean;
    editedContent?: unknown;
    isContinued?: boolean;
  };
};

export type TurnTitleDependencies<R extends TurnTitleRequest> = {
  tasks: Pick<TitleTasks, 'admit'>;
  env?: TitleEnvironment;
  /** Produces the title text; the task owns its deadline, save and delivery. */
  generate: (req: R, input: TitleGeneration) => Promise<string | undefined>;
};

/** One chat turn's handle on its conversation's title attempt. */
export type TurnTitle = {
  /** Once the agent client is initialized, clears `titleDue` and releases the attempt when
   *  the resolved backing endpoint disables automatic titles. */
  configure: (client: TitleClient) => void;
  /** At turn start: `immediate` timing generates from the user's message alongside the reply
   *  on a first turn (retries wait for success). Until `finish`, aborting `signal` (the user's
   *  Stop) stops a title still generating. */
  begin: (input: {
    timing: string;
    client: TitleClient;
    ready: Promise<void>;
    signal: AbortSignal;
  }) => void;
  /** Once the reply is persisted, before the job completes (which also aborts its signal): a
   *  stopped, truncated, refused or filtered turn (or a retry whose chat was titled mid-turn)
   *  stops a title still generating; otherwise `final` timing or a retry generates from the
   *  finished reply. Either way the title stops following the job. */
  finish: (input: {
    timing: string;
    stopped: boolean;
    client: TitleClient;
    ready: Promise<void>;
    conversation?: Pick<TurnTitleConversation, 'title' | 'titleSetByUser'> | null;
    content?: ReadonlyArray<ReplyPart> | null;
    text?: string | null;
  }) => void;
  /** Stops a title still generating (Stop, a lost claim, an approval pause). */
  stop: () => void;
  /** Discards the attempt outright (a failed turn). */
  discard: () => void;
  /** Settles an attempt that never started; a no-op once it has. */
  release: () => Promise<void>;
  /** Runs `dispose` once the title no longer needs the turn's agent run: at once when none runs. */
  afterTitle: (dispose: () => void) => void;
};

function isEndpointTitleDisabled(
  req: TitleRequest,
  endpoint: string | null | undefined,
  allowAgentsEndpoint: boolean,
): boolean {
  if (!endpoint || isDiscordAsk(req)) {
    return false;
  }
  if (!allowAgentsEndpoint && endpoint === EModelEndpoint.agents) {
    return false;
  }
  try {
    return (
      resolveTitleSource(endpoint, req.config as AppConfig | undefined).config.titleConvo === false
    );
  } catch {
    return false;
  }
}

function readPartText(part: ReplyPart): string {
  if (part?.type !== ContentTypes.TEXT) return '';
  if (typeof part.text === 'string') return part.text;
  const value =
    part.text != null && typeof part.text === 'object'
      ? (part.text as { value?: unknown }).value
      : undefined;
  return typeof value === 'string' ? value : '';
}

/** A turn failed for titling only when its reply carries an error part and no readable text. */
function isFailedReply(content?: ReadonlyArray<ReplyPart> | null, text?: string | null): boolean {
  if (content?.some(isFailurePart) !== true) return false;
  return (
    !(typeof text === 'string' && text.trim().length > 0) &&
    !content.some((part) => readPartText(part).trim().length > 0)
  );
}

/** The stored generation-job metadata fields a resumed title decision inspects. */
export type ResumedTitleMetadata = Pick<
  GenerationJobMetadata,
  | 'trigger'
  | 'scheduleId'
  | 'agentEventDeliveryKey'
  | 'agentEventBindingId'
  | 'compact'
  | 'isContinued'
  | 'createdTurn'
  | 'mcpRequestBody'
>;

function isOwnQueuedTurnTrigger(trigger: ResumedTitleMetadata['trigger']): boolean {
  return (
    trigger != null &&
    trigger.subject == null &&
    trigger.origin == null &&
    trigger.delivery?.event.type === AGENT_QUEUED_TURN_EVENT
  );
}

function readResumedTurnFlags(meta?: ResumedTitleMetadata | null) {
  if (meta == null) return undefined;
  return {
    triggered:
      meta.scheduleId != null ||
      meta.agentEventDeliveryKey != null ||
      meta.agentEventBindingId != null ||
      (meta.trigger != null && !isOwnQueuedTurnTrigger(meta.trigger)),
    compact: meta.compact === true || meta.createdTurn?.compact === true,
    editedContent:
      meta.createdTurn?.editedContent != null ||
      (meta.mcpRequestBody?.parentMessageId != null &&
        meta.mcpRequestBody.parentMessageId === meta.mcpRequestBody.messageId),
    isContinued: meta.isContinued === true || meta.createdTurn?.isContinued === true,
  };
}

/** Shared retry eligibility gate for both live turns and resumed approval turns. */
function canRetryConversationTitle(input: {
  conversation?: TurnTitleConversation | null;
  req?: TurnTitleRequest;
  meta?: ResumedTitleMetadata | null;
  triggered?: boolean;
  compact?: boolean;
  editedContent?: boolean;
  isContinued?: boolean;
}): boolean {
  const convo = input.conversation;
  const fromMeta = readResumedTurnFlags(input.meta);
  const triggered =
    input.triggered ??
    fromMeta?.triggered ??
    (input.req != null && isTriggered(input.req) && !isOwnQueuedTurn(input.req));
  const compact = input.compact ?? fromMeta?.compact ?? input.req?.body?.compact === true;
  const edited =
    input.editedContent ?? fromMeta?.editedContent ?? input.req?.body?.editedContent != null;
  const continued =
    input.isContinued ?? fromMeta?.isContinued ?? input.req?.body?.isContinued === true;
  return (
    convo?.titleDue === true &&
    !hasTitle(convo) &&
    !isTemporaryRecord(convo) &&
    convo.subagentThread == null &&
    !triggered &&
    !compact &&
    !edited &&
    !continued
  );
}

/** The user text to title a resumed approval turn from, or `undefined` when it gets no title. */
export function getResumedTitleText(input: {
  req?: TurnTitleRequest;
  meta?: ResumedTitleMetadata | null;
  interrupted?: boolean;
  isFirstTurn: boolean;
  isTemporary?: boolean;
  triggered?: boolean;
  compact?: boolean;
  editedContent?: boolean;
  isContinued?: boolean;
  conversation?: TurnTitleConversation | null;
  userMessage?: { text?: string; files?: TFile[] | null } | null;
  client?: Pick<TitleClient, 'truncationSink'> | null;
  content?: ReadonlyArray<ReplyPart> | null;
  text?: string | null;
}): string | undefined {
  if (
    input.interrupted ||
    input.isTemporary ||
    isTitleBlocked(input.client) ||
    isFailedReply(input.content, input.text)
  ) {
    return undefined;
  }
  const eligible = input.isFirstTurn
    ? !hasTitle(input.conversation) &&
      !(input.conversation != null && isTemporaryRecord(input.conversation)) &&
      input.conversation?.subagentThread == null
    : canRetryConversationTitle(input);
  if (!eligible) return undefined;
  const text = input.userMessage?.text || getAttachmentTitleText(input.userMessage?.files);
  return text.trim() ? text : undefined;
}

export type ResumedTitleEvent = {
  conversationId: string;
  title: string;
};

/** Whether the start ACK should report `titlePending` (`true` on admitted retry, `false` on skipped new chat). */
export function startTitleFields(input: {
  admitted: boolean;
  isNewConvo: boolean;
  hasGenerator: boolean;
}): { titlePending?: boolean } {
  if (input.admitted && !input.isNewConvo) return { titlePending: true };
  if (!input.admitted && input.isNewConvo && input.hasGenerator) return { titlePending: false };
  return {};
}

/** Generates and publishes a resumed approval turn's title. Retries claim atomically via
 *  `tasks.admit(owner, { ifIdle: true })` so a live attempt on any replica is never duplicated;
 *  a resumed first turn keeps running as before without blocking on its own paused turn.
 *  `onTitle` always receives the persisted title (including a mid-call user rename) for the
 *  final event, while `onTitleGenerated` fires only when a generated title was saved. */
export async function runResumedTurnTitle<R extends TurnTitleRequest>(
  deps: {
    tasks: Pick<TitleTasks, 'admit'>;
    generate?: (req: R, input: TitleGeneration) => Promise<string | undefined>;
    publish?: (
      req: R,
      input: {
        text: string;
        conversationId: string;
        client?: TitleClient | null;
        onTitleGenerated?: (event: ResumedTitleEvent) => Promise<void> | void;
      },
    ) => Promise<void>;
  },
  input: Parameters<typeof getResumedTitleText>[0] & {
    req: R;
    conversationId: string;
    client?: TitleClient | null;
    onTitle?: (title: string) => void;
    onTitleGenerated?: (event: ResumedTitleEvent) => Promise<void> | void;
  },
): Promise<void> {
  const text = getResumedTitleText(input);
  if (!text) return;
  const { req, conversationId, client, isFirstTurn, onTitle, onTitleGenerated } = input;
  const userId = req.user?.id;
  if (!userId) return;
  const announceGenerated = (event: ResumedTitleEvent) => {
    onTitle?.(event.title);
    return onTitleGenerated?.(event);
  };
  if (isFirstTurn) {
    if (deps.publish != null) {
      await deps.publish(req, {
        text,
        conversationId,
        client,
        onTitleGenerated: announceGenerated,
      });
    }
    return;
  }
  const owner = {
    userId,
    tenantId: req.user?.tenantId || undefined,
    conversationId,
    ctx: getConversationWriteContext(req),
  };
  const attempt = await deps.tasks.admit(owner, { ifIdle: true });
  if (attempt == null) return;
  if (deps.generate != null) {
    const saved = await attempt.run({
      timeoutMs: getOutboundTimeoutMs(req.config, 'titleMs'),
      generate: (signal) => deps.generate!(req, { text, client, signal }),
    });
    if (saved?.title) {
      onTitle?.(saved.title);
      if (saved.titleSetByUser !== true) {
        await onTitleGenerated?.({ conversationId: saved.conversationId, title: saved.title });
      }
    }
    return;
  }
  if (deps.publish == null) {
    await attempt.release();
    return;
  }
  try {
    await deps.publish(req, {
      text,
      conversationId,
      client,
      onTitleGenerated: announceGenerated,
    });
  } finally {
    await attempt.release();
  }
}

/**
 * Admits the title attempt of a conversation's first turn (or of a later turn when the first turn
 * expected an automatic title and never received one), before the start response lets the browser
 * ask about it. Returns `null` for a turn that gets no automatic title: an ordinary follow-up, an
 * existing chat not owed a title, a manually named or temporary conversation, no generator, or
 * policy disabling titles.
 */
export async function admitTurnTitle<R extends TurnTitleRequest>(
  deps: TurnTitleDependencies<R> | null | undefined,
  req: R,
  turn: {
    conversationId: string;
    parentMessageId?: string | null;
    isNewConvo: boolean;
    endpoint?: string | null;
    conversation?: TurnTitleConversation | null;
  },
): Promise<TurnTitle | null> {
  const userId = req.user?.id;
  if (
    deps?.generate == null ||
    !userId ||
    !allowsAgentTitle(req, deps.env) ||
    isEndpointTitleDisabled(req, turn.endpoint, false)
  ) {
    return null;
  }
  const text = req.body?.text || getAttachmentTitleText(req.body?.files);
  const isFirstTurn = turn.isNewConvo && turn.parentMessageId === Constants.NO_PARENT;
  if (isFirstTurn) {
    if (readSessionStartTitle(req) != null) return null;
  } else if (
    turn.isNewConvo ||
    !canRetryConversationTitle({ conversation: turn.conversation, req }) ||
    !text.trim()
  ) {
    return null;
  }
  const owner = {
    userId,
    tenantId: req.user?.tenantId || undefined,
    conversationId: turn.conversationId,
    ctx: getConversationWriteContext(req),
  };
  const attempt = isFirstTurn
    ? await deps.tasks.admit(owner)
    : await deps.tasks.admit(owner, { ifIdle: true });
  if (attempt == null) {
    return null;
  }
  if (isFirstTurn && !isTriggered(req)) {
    updateChatTurnState(req, { titleDue: true });
  }
  let disabled = false;
  let released = false;
  let running: Promise<unknown> | undefined;
  let detach = (): void => undefined;
  const release = () => {
    if (released) {
      return Promise.resolve();
    }
    released = true;
    return attempt.release();
  };
  const stop = () => {
    detach();
    attempt.stop();
  };

  const start = (client: TitleClient, ready: Promise<void>, immediate: boolean) => {
    running = attempt.run({
      ready,
      timeoutMs: getOutboundTimeoutMs(req.config, 'titleMs'),
      generate: (signal) =>
        deps.generate(req, { text, client, signal, ...(immediate && { immediate: true }) }),
    });
  };

  return {
    configure: (client) => {
      if (disabled) {
        return;
      }
      const off =
        !allowsAgentTitle(req, deps.env, client.options?.titleConvo) ||
        isEndpointTitleDisabled(req, client.options?.agent?.endpoint, true);
      if (!off) {
        return;
      }
      disabled = true;
      if (isFirstTurn) {
        updateChatTurnState(req, { titleDue: false });
      }
      detach();
      void release();
    },
    begin: ({ timing, client, ready, signal }) => {
      if (disabled) {
        return;
      }
      if (signal.aborted) {
        attempt.stop();
      } else {
        signal.addEventListener('abort', stop, { once: true });
        detach = () => signal.removeEventListener('abort', stop);
      }
      if (isFirstTurn && timing === 'immediate') {
        start(client, ready, true);
      }
    },
    finish: ({ timing, stopped, client, ready, conversation, content, text: replyText }) => {
      detach();
      if (disabled) {
        return;
      }
      if (isFailedReply(content, replyText)) {
        attempt.discard();
      } else if (stopped || isTitleBlocked(client) || (!isFirstTurn && hasTitle(conversation))) {
        attempt.stop();
      } else if (!isFirstTurn || timing !== 'immediate') {
        start(client, ready, false);
      }
    },
    stop,
    discard: () => {
      detach();
      attempt.discard();
      if (running == null) {
        void release();
      }
    },
    release,
    afterTitle: (dispose) => {
      if (running == null) {
        dispose();
        return;
      }
      void running.finally(dispose);
    },
  };
}
