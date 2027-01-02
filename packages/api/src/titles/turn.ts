import { Constants, EModelEndpoint, isFailurePart } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { TFile } from 'librechat-data-provider';
import type { TitleClient, TitleEnvironment, TitleGeneration, TitleRequest } from './generate';
import type { TitleTasks } from './task';
import { isOwnQueuedTurn, isTriggered } from '~/agents/chat/origin';
import { getConversationWriteContext } from '~/conversations/save';
import { readSessionStartTitle } from '~/agents/sessions/origin';
import { allowsAgentTitle, isTitleBlocked } from './generate';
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
  subagentThread?: unknown;
};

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
   *  stopped, truncated, refused or filtered turn (or a chat titled mid-turn) stops a title still
   *  generating; otherwise `final` timing or a retry generates from the finished reply. Either way
   *  the title stops following the job. */
  finish: (input: {
    timing: string;
    stopped: boolean;
    client: TitleClient;
    ready: Promise<void>;
    conversation?: Pick<TurnTitleConversation, 'title' | 'titleSetByUser'> | null;
    content?: ReadonlyArray<{ type?: string; error?: unknown } | null | undefined> | null;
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

/** The user text to title a resumed approval turn from, or `undefined` when it gets no title. */
export function getResumedTitleText(input: {
  interrupted?: boolean;
  isFirstTurn: boolean;
  isTemporary?: boolean;
  conversation?: TurnTitleConversation | null;
  userMessage?: { text?: string; files?: TFile[] | null } | null;
  client?: Pick<TitleClient, 'truncationSink'> | null;
  content?: ReadonlyArray<{ type?: string; error?: unknown } | null | undefined> | null;
}): string | undefined {
  if (
    input.interrupted ||
    input.isTemporary ||
    input.conversation?.isTemporary === true ||
    input.conversation?.subagentThread != null ||
    (!input.isFirstTurn && input.conversation?.titleDue !== true) ||
    hasTitle(input.conversation) ||
    isTitleBlocked(input.client) ||
    input.content?.some(isFailurePart) === true
  ) {
    return undefined;
  }
  const text = input.userMessage?.text || getAttachmentTitleText(input.userMessage?.files);
  return text.trim() ? text : undefined;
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
    if (readSessionStartTitle(req) != null) {
      return null;
    }
  } else {
    const convo = turn.conversation;
    if (
      turn.isNewConvo ||
      convo?.titleDue !== true ||
      hasTitle(convo) ||
      convo.isTemporary === true ||
      convo.subagentThread != null ||
      (isTriggered(req) && !isOwnQueuedTurn(req)) ||
      req.body?.compact === true ||
      req.body?.editedContent != null ||
      req.body?.isContinued === true ||
      !text.trim()
    ) {
      return null;
    }
  }
  const attempt = await deps.tasks.admit({
    userId,
    tenantId: req.user?.tenantId || undefined,
    conversationId: turn.conversationId,
    ctx: getConversationWriteContext(req),
  });
  if (isFirstTurn && !isTriggered(req)) {
    updateChatTurnState(req, { titleDue: true });
  }
  let disabled = false;
  let released = false;
  let running: Promise<void> | undefined;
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
    finish: ({ timing, stopped, client, ready, conversation, content }) => {
      detach();
      if (disabled) {
        return;
      }
      const failed = content?.some(isFailurePart) === true;
      if (failed) {
        attempt.discard();
      } else if (stopped || isTitleBlocked(client) || hasTitle(conversation)) {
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
