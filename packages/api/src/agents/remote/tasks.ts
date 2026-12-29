import { logger } from '@librechat/data-schemas';
import { EModelEndpoint, AGENT_BACKGROUND_RUN_END_WAIT_MS_DEFAULT } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { TerminalSteerHook } from '../steering/runtime';
import type { BackgroundTask } from '../background';
import { CHECK_BACKGROUND_TASK_NAME, backgroundTaskRegistry } from '../background';
import { getSafeErrorMetadata } from '~/utils/errors';
import { hasToolCalls } from '../truncation';

/** How long a cancelled task gets to end, so that the model can be told what became of it. */
const CANCEL_GRACE_MS = 5_000;
/** How often the process of a paused run looks whether its response has ended. */
const PAUSE_CHECK_MS = 5_000;

type Registry = Pick<
  typeof backgroundTaskRegistry,
  'list' | 'onSettled' | 'markReported' | 'requestCancellation'
>;

export interface RunTasksParams {
  /** The id of the response, which is the same before and after a pause. */
  runId: string;
  userId: string;
  conversationId: string;
  signal: AbortSignal;
  agents: ReadonlyArray<{ backgroundToolNames?: string[] }>;
  appConfig?: Pick<AppConfig, 'endpoints'>;
}

/**
 * The tools that a run of the API started in the background. Its caller gets one answer and no
 * later turn, so nothing of them outlives the response: the run waits for them before it ends.
 */
export interface RunTasks {
  /** Ends the run only once its tasks have ended and the model knows that they did. */
  hook: TerminalSteerHook;
  /** The longest that `hook` can take. */
  hookMs: number;
  /** Whether a task still runs, or has ended without the model knowing. */
  isOpen: () => boolean;
  /**
   * Waits for the open tasks and cancels those that are left at the limit. It is one for the whole
   * run; an approval starts a run of its own. Returns what to tell the model about them; nothing
   * if the run was stopped.
   */
  finish: (signal?: AbortSignal) => Promise<string | undefined>;
  /** Cancels what still runs. */
  cancel: () => void;
  /** Lets the tasks of a paused run go on, until its response ends in whatever process. */
  keepUntil: (isOver: () => Promise<boolean>) => void;
}

const describe = ({ id, status, toolName }: BackgroundTask) =>
  `${id} (${toolName}): ${status === 'running' ? 'cancelled, but it has not stopped yet' : status}`;

/** Undefined for a run whose agents cannot start anything in the background. */
export function createRunTasks(
  { runId, userId, conversationId, signal, agents, appConfig }: RunTasksParams,
  registry: Registry = backgroundTaskRegistry,
): RunTasks | undefined {
  if (!agents.some(({ backgroundToolNames }) => backgroundToolNames?.length)) return undefined;
  const limitMs =
    appConfig?.endpoints?.[EModelEndpoint.agents]?.backgroundTasks?.runEndWaitMs ??
    AGENT_BACKGROUND_RUN_END_WAIT_MS_DEFAULT;
  let leftMs = limitMs;

  const own = () =>
    registry.list(userId, conversationId).filter(({ messageId }) => messageId === runId);
  const running = () => own().filter(({ status }) => status === 'running');
  /** A task that the model cancelled itself needs no wait and no report. */
  const open = () => own().filter(({ reported }) => reported !== true);
  const awaited = () => open().filter(({ status }) => status === 'running');

  const settled = (ms: number, stop: AbortSignal) =>
    new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        off();
        stop.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      const off = registry.onSettled(userId, conversationId, () => {
        if (awaited().length === 0) done();
      });
      stop.addEventListener('abort', done, { once: true });
      if (stop.aborted || awaited().length === 0) done();
    });

  const cancel = () => {
    for (const { id } of running()) registry.requestCancellation(userId, conversationId, id);
  };

  const finish = async (other?: AbortSignal) => {
    const stop = other ? AbortSignal.any([signal, other]) : signal;
    const begun = Date.now();
    await settled(leftMs, stop);
    leftMs = Math.max(0, leftMs - (Date.now() - begun));
    if (!stop.aborted && awaited().length > 0) {
      for (const { id } of awaited()) registry.requestCancellation(userId, conversationId, id);
      await settled(CANCEL_GRACE_MS, stop);
    }
    if (stop.aborted) return undefined;
    const ended = open();
    if (ended.length === 0) return undefined;
    for (const { id } of ended) registry.markReported(userId, conversationId, id);
    return `Background tasks of this response have ended: ${ended.map(describe).join('; ')}. Read each result you need with ${CHECK_BACKGROUND_TASK_NAME}: it is not available after this response.`;
  };

  return {
    cancel,
    finish,
    hookMs: limitMs + 2 * CANCEL_GRACE_MS,
    isOpen: () => open().length > 0,
    hook: async (input, stop) => {
      if (
        input.stopReason != null ||
        input.continuationPlanned ||
        input.continuationPrevented ||
        input.continuationBudgetRemaining <= 0 ||
        // A call for the caller to run ends the response: nothing may follow it.
        hasToolCalls(input.messages[input.messages.length - 1])
      ) {
        return { decision: 'continue' };
      }
      const news = await finish(stop);
      if (news == null) return { decision: 'continue' };
      return {
        decision: 'block',
        injectedMessages: [
          {
            role: 'user',
            isMeta: true,
            source: 'system',
            content: `${news} Then finish your answer. What you have written is already part of it, so do not repeat that.`,
          },
        ],
      };
    },
    keepUntil: (isOver) => {
      const check = async () => {
        if (running().length === 0) return;
        try {
          if (await isOver()) return cancel();
        } catch (error) {
          logger.warn(
            `[background] Could not read whether paused response ${runId} has ended:`,
            getSafeErrorMetadata(error),
          );
        }
        setTimeout(check, PAUSE_CHECK_MS).unref();
      };
      void check();
    },
  };
}
