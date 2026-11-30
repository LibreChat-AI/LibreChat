import { Constants } from 'librechat-data-provider';
import type { TFile } from 'librechat-data-provider';
import type { TitleClient, TitleGeneration, TitleRequest } from './generate';
import type { TitleTasks } from './task';
import { getConversationWriteContext } from '~/conversations/save';
import { getAttachmentTitleText } from '~/files/context';
import { getOutboundTimeoutMs } from '~/utils/timeouts';

/** The chat request fields a first turn's title reads. */
export type TurnTitleRequest = TitleRequest & {
  user?: { id?: string; tenantId?: string | null };
  body?: TitleRequest['body'] & { text?: string; files?: TFile[] | null };
};

export type TurnTitleDependencies<R extends TurnTitleRequest> = {
  tasks: Pick<TitleTasks, 'admit'>;
  /** Produces the title text; the task owns its deadline, save and delivery. */
  generate: (req: R, input: TitleGeneration) => Promise<string | undefined>;
};

/** One chat turn's handle on its conversation's title attempt. */
export type TurnTitle = {
  /** At turn start: `immediate` timing generates from the user's message alongside the reply. */
  begin: (input: { timing: string; client: TitleClient; ready: Promise<void> }) => void;
  /** After the reply: a stopped or truncated turn stops a title still generating; otherwise
   *  `final` timing generates from the finished reply. */
  finish: (input: {
    timing: string;
    stopped: boolean;
    client: TitleClient;
    ready: Promise<void>;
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

/**
 * Admits the title attempt of a conversation's first turn, before the start response lets the
 * browser ask about it. Returns `null` for a turn that gets no automatic title: a follow-up, an
 * existing or temporary conversation, or no generator.
 */
export async function admitTurnTitle<R extends TurnTitleRequest>(
  deps: TurnTitleDependencies<R> | null | undefined,
  req: R,
  turn: { conversationId: string; parentMessageId?: string | null; isNewConvo: boolean },
): Promise<TurnTitle | null> {
  const userId = req.user?.id;
  if (
    deps?.generate == null ||
    !userId ||
    !turn.isNewConvo ||
    turn.parentMessageId !== Constants.NO_PARENT ||
    req.body?.isTemporary
  ) {
    return null;
  }
  const attempt = await deps.tasks.admit({
    userId,
    tenantId: req.user?.tenantId || undefined,
    conversationId: turn.conversationId,
    ctx: getConversationWriteContext(req),
  });
  const text = req.body?.text || getAttachmentTitleText(req.body?.files);
  let running: Promise<void> | undefined;

  const start = (client: TitleClient, ready: Promise<void>, immediate: boolean) => {
    running = attempt.run({
      ready,
      timeoutMs: getOutboundTimeoutMs(req.config, 'titleMs'),
      generate: (signal) =>
        deps.generate(req, { text, client, signal, ...(immediate && { immediate: true }) }),
    });
  };

  return {
    begin: ({ timing, client, ready }) => {
      if (timing === 'immediate') start(client, ready, true);
    },
    finish: ({ timing, stopped, client, ready }) => {
      if (stopped) {
        attempt.stop();
      } else if (timing !== 'immediate') {
        start(client, ready, false);
      }
    },
    stop: () => attempt.stop(),
    discard: () => attempt.discard(),
    release: () => attempt.release(),
    afterTitle: (dispose) => {
      if (running == null) {
        dispose();
        return;
      }
      void running.finally(dispose);
    },
  };
}
