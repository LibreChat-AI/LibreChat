import type { CycleCounter } from './types';
import { mcpConfig } from './mcpConfig';

/** Connect/disconnect cycles in the current window, and the pause once there were too many. */
export interface CycleState {
  cycleCount: number;
  cycleWindowStart: number;
  cooldownUntil: number;
}

/** Counts a cycle; true when it reaches the limit and starts the cooldown. */
export function countCycle(state: CycleState, now: number): boolean {
  if (now - state.cycleWindowStart > mcpConfig.CB_CYCLE_WINDOW_MS) {
    state.cycleCount = 0;
    state.cycleWindowStart = now;
  }
  state.cycleCount++;
  const limited = state.cycleCount >= mcpConfig.CB_MAX_CYCLES;
  if (limited) {
    state.cooldownUntil = now + mcpConfig.CB_CYCLE_COOLDOWN_MS;
    state.cycleCount = 0;
    state.cycleWindowStart = now;
  }
  return limited;
}

export function releaseCycle(state: CycleState | undefined): void {
  if (state && state.cycleCount > 0) {
    state.cycleCount--;
  }
}

/**
 * Cycles of user connections, per user and server. A loop belongs to the person whose connection
 * loops, so it must not stop other people. The owner of the connections holds the counts, because a
 * loop can also replace its connection each time.
 */
export class UserCycles {
  private readonly states = new Map<string, CycleState>();
  private sweptAt = 0;

  public get size(): number {
    return this.states.size;
  }

  public for(userId: string, serverName: string): CycleCounter {
    const key = this.key(userId, serverName);
    return {
      record: () => this.record(key),
      release: () => releaseCycle(this.states.get(key)),
      isBlocked: () => Date.now() < (this.states.get(key)?.cooldownUntil ?? 0),
    };
  }

  public clear(userId: string, serverName: string): void {
    this.states.delete(this.key(userId, serverName));
  }

  private key(userId: string, serverName: string): string {
    return JSON.stringify([userId, serverName]);
  }

  private record(key: string): boolean {
    const now = Date.now();
    this.sweep(now);
    let state = this.states.get(key);
    if (!state) {
      state = { cycleCount: 0, cycleWindowStart: now, cooldownUntil: 0 };
      this.states.set(key, state);
    }
    return countCycle(state, now);
  }

  /** Drops counts whose window and cooldown are over, at most once per window. */
  private sweep(now: number): void {
    if (now - this.sweptAt <= mcpConfig.CB_CYCLE_WINDOW_MS) {
      return;
    }
    this.sweptAt = now;
    for (const [key, state] of this.states) {
      if (
        now >= state.cooldownUntil &&
        now - state.cycleWindowStart > mcpConfig.CB_CYCLE_WINDOW_MS
      ) {
        this.states.delete(key);
      }
    }
  }
}
