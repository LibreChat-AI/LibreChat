import type { TMessage } from 'librechat-data-provider';
import type { ChatBackend } from '../../core/transport/backend';
import type { ChatStreamStatus } from '../../core/types';
import type { ChatTurnEnding } from './events';
import { statusOf, isDenied } from './backend';
import { endingOf } from './turns';

/** A reply the server writes, by what its status names it. */
export type Run = Pick<ChatTurnEnding, 'conversationId' | 'resumed' | 'firstTextMs'> & {
  turnId: string;
  createdAt: number;
  /** The message the server saves it under, once the server has named that. */
  responseId?: string;
  /** Whether a stop asked for in this panel ended it, which its answer can still say later. */
  stop?: { readonly own: boolean; readonly answered?: Promise<void> };
};

/** Reads the server's view of a conversation's reply. */
export type AskStatus = (conversationId: string) => Promise<ChatStreamStatus>;

/** Reads a reply the server has saved, which says more of its ending than the status does. */
export type LoadReply = NonNullable<ChatBackend['loadMessage']>;

/** The replies the panel stopped following, whose endings only the server knows. */
export type Runs = {
  /** This panel follows the reply, which is then not asked about. */
  follow(turnId: string, panel: object): void;
  /** This panel no longer does. `over` when the server said nothing runs. */
  lose(run: Run, panel: object, over?: boolean): void;
  /** Reports an ending, once for each reply. */
  end(ending: ChatTurnEnding): void;
  /** Who can ask the server now; nobody while no panel is mounted. */
  use(ask: AskStatus | undefined, load?: LoadReply): void;
  /** Another account: nothing of the last one's is asked or told. */
  forget(): void;
};

type Lost = {
  run: Run;
  tries: number;
  /** How often its saved reply could not be read. */
  misses: number;
  timer?: ReturnType<typeof setTimeout>;
};

/** Waits between questions about one reply: most end within seconds, and a paused one can take
 *  hours. */
const DELAYS = [2000, 4000, 8000, 15000, 30000, 60000];

/** How often a saved reply is asked for before the ending is told without it. */
const READS = 3;

/** Whether asking again is pointless. */
const isRefused = (error: unknown): boolean => isDenied(error) || statusOf(error) === 401;

export function createRuns(tell: (ending: ChatTurnEnding) => void): Runs {
  const lost = new Map<string, Lost>();
  /** Two panels on one controller can follow the same reply, as while one replaces the other. */
  const panels = new Map<string, Set<object>>();
  const ended = new Set<string>();
  let ask: AskStatus | undefined;
  let load: LoadReply | undefined;

  const drop = (turnId: string) => {
    clearTimeout(lost.get(turnId)?.timer);
    lost.delete(turnId);
  };

  const end = (ending: ChatTurnEnding) => {
    const { turnId } = ending;
    if (turnId !== undefined) {
      if (ended.has(turnId)) {
        return;
      }
      ended.add(turnId);
      panels.delete(turnId);
      drop(turnId);
    }
    tell(ending);
  };

  /**
   * Reports how a run ended, once the server says that it did; whether there is nothing more to ask.
   * The server saves a reply before it says so. Where its status no longer names the run, as after a
   * newer turn, the saved reply alone tells.
   */
  const read = async (entry: Lost, asking: AskStatus, current: () => boolean): Promise<boolean> => {
    const { turnId, createdAt, stop, responseId: named, ...run } = entry.run;
    const { conversationId } = run;
    const status = await asking(conversationId);
    const { terminalOutcome } = status;
    const outcome = terminalOutcome?.createdAt === createdAt ? terminalOutcome : undefined;
    const replaced = status.createdAt != null && status.createdAt !== createdAt;
    if (!outcome && status.active && !replaced) {
      return false;
    }
    /* Only the answer to a stop says whose it was, so the ending waits for the next question. */
    if (stop?.answered && (!outcome || outcome.status === 'aborted')) {
      return false;
    }
    const responseId = outcome?.responseMessageId ?? named;
    let message: TMessage | null = null;
    if (responseId !== undefined && load && current()) {
      try {
        message = await load({ conversationId, messageId: responseId });
      } catch (error) {
        entry.misses += 1;
        if (!isRefused(error) && entry.misses < READS) {
          throw error;
        }
      }
    }
    if (!current() || (!outcome && !message)) {
      return true;
    }
    const { completedAt } = outcome ?? {};
    const ending = endingOf(
      {
        message: message ?? undefined,
        isAbort: outcome?.status === 'aborted',
        isError: outcome?.status === 'error',
      },
      stop?.own === true,
    );
    end({
      type: 'turn',
      ...ending,
      ...run,
      turnId,
      left: true,
      responseId,
      ...(completedAt != null &&
        !run.resumed && { durationMs: Math.max(0, completedAt - createdAt) }),
    });
    return true;
  };

  const schedule = (entry: Lost, soon = false) => {
    const asking = ask;
    clearTimeout(entry.timer);
    if (!asking) {
      return;
    }
    const { turnId } = entry.run;
    const current = () => ask === asking && lost.get(turnId) === entry;
    const wait = soon ? 0 : DELAYS[Math.min(entry.tries, DELAYS.length - 1)];
    entry.timer = setTimeout(() => {
      entry.tries += 1;
      read(entry, asking, current)
        .catch(isRefused)
        .then((over) => {
          if (!current()) {
            return;
          }
          if (over) {
            drop(turnId);
          } else {
            schedule(entry);
          }
        });
    }, wait);
  };

  return {
    end,
    follow(turnId, panel) {
      drop(turnId);
      if (!ended.has(turnId)) {
        panels.set(turnId, (panels.get(turnId) ?? new Set()).add(panel));
      }
    },
    lose(run, panel, over) {
      const others = panels.get(run.turnId);
      others?.delete(panel);
      if (others?.size || ended.has(run.turnId) || (lost.has(run.turnId) && !over)) {
        return;
      }
      panels.delete(run.turnId);
      drop(run.turnId);
      const entry: Lost = { run, tries: 0, misses: 0 };
      lost.set(run.turnId, entry);
      schedule(entry, over);
    },
    use(next, loader) {
      load = loader;
      if (next === ask) {
        return;
      }
      ask = next;
      for (const entry of lost.values()) {
        entry.tries = 0;
        schedule(entry);
      }
    },
    forget() {
      for (const turnId of [...lost.keys()]) {
        drop(turnId);
      }
      panels.clear();
      ended.clear();
    },
  };
}
