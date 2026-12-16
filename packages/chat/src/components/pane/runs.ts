import type { ChatStreamStatus } from '../../core/types';
import type { ChatTurnEnding } from './events';
import { statusOf, isDenied } from './backend';

/** A reply the server writes, by what its status names it. */
export type Run = Pick<ChatTurnEnding, 'conversationId' | 'resumed'> & {
  turnId: string;
  createdAt: number;
  /** Whether a stop asked for in this panel ended it, which its answer can still say later. */
  stop?: { readonly own: boolean; readonly answered?: Promise<void> };
};

/** Reads the server's view of a conversation's reply. */
export type AskStatus = (conversationId: string) => Promise<ChatStreamStatus>;

/** The replies the panel stopped following, whose endings only the server knows. */
export type Runs = {
  /** This panel follows the reply, which is then not asked about. */
  follow(turnId: string, panel: object): void;
  /** This panel no longer does. `over` when the server said nothing runs. */
  lose(run: Run, panel: object, over?: boolean): void;
  /** Reports an ending, once for each reply. */
  end(ending: ChatTurnEnding): void;
  /** Who can ask the server now; nobody while no panel is mounted. */
  use(ask: AskStatus | undefined): void;
  /** Another account: nothing of the last one's is asked or told. */
  forget(): void;
};

type Lost = { run: Run; tries: number; timer?: ReturnType<typeof setTimeout> };

/** Waits between questions about one reply: most end within seconds, and a paused one can take
 *  hours. */
const DELAYS = [2000, 4000, 8000, 15000, 30000, 60000];

const phases = { complete: 'finished', aborted: 'stopped', error: 'failed' } as const;

export function createRuns(tell: (ending: ChatTurnEnding) => void): Runs {
  const lost = new Map<string, Lost>();
  /** Two panels on one controller can follow the same reply, as while one replaces the other. */
  const panels = new Map<string, Set<object>>();
  const ended = new Set<string>();
  let ask: AskStatus | undefined;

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

  /** Reports what the status says of a run; whether there is nothing more to ask. */
  const read = ({ turnId, createdAt, stop, ...run }: Run, status: ChatStreamStatus): boolean => {
    const outcome = status.terminalOutcome;
    if (outcome?.createdAt === createdAt) {
      /* Only the answer to a stop says whose it was, so the ending waits for the next question. */
      if (outcome.status === 'aborted' && stop?.answered) {
        return false;
      }
      end({
        type: 'turn',
        phase: phases[outcome.status],
        ...(outcome.status === 'aborted' && { reason: stop?.own ? 'user' : 'unknown' }),
        ...run,
        turnId,
        left: true,
        responseId: outcome.responseMessageId,
      });
      return true;
    }
    /* Over without a word of how, or a newer reply has taken its place. */
    return !status.active || (status.createdAt != null && status.createdAt !== createdAt);
  };

  const schedule = (entry: Lost, soon = false) => {
    const asking = ask;
    clearTimeout(entry.timer);
    if (!asking) {
      return;
    }
    const { run } = entry;
    const current = () => ask === asking && lost.get(run.turnId) === entry;
    const wait = soon ? 0 : DELAYS[Math.min(entry.tries, DELAYS.length - 1)];
    entry.timer = setTimeout(() => {
      entry.tries += 1;
      asking(run.conversationId).then(
        (status) => {
          if (!current()) {
            return;
          }
          if (read(run, status)) {
            drop(run.turnId);
          } else {
            schedule(entry);
          }
        },
        (error: unknown) => {
          if (!current()) {
            return;
          }
          if (isDenied(error) || statusOf(error) === 401) {
            drop(run.turnId);
          } else {
            schedule(entry);
          }
        },
      );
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
      const entry: Lost = { run, tries: 0 };
      lost.set(run.turnId, entry);
      schedule(entry, over);
    },
    use(next) {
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
