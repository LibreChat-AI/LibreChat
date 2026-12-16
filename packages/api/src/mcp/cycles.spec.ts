import { mcpConfig } from './mcpConfig';
import { UserCycles } from './cycles';

describe('UserCycles', () => {
  const { CB_MAX_CYCLES, CB_CYCLE_WINDOW_MS, CB_CYCLE_COOLDOWN_MS } = mcpConfig;

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const spend = (cycles: UserCycles, userId: string, serverName = 'server') => {
    const counter = cycles.for(userId, serverName);
    return Array.from({ length: CB_MAX_CYCLES }, () => counter.record());
  };

  it('blocks only the person and server that reached the limit, until the cooldown ends', () => {
    const cycles = new UserCycles();
    const results = spend(cycles, 'a');

    expect(results.indexOf(true)).toBe(CB_MAX_CYCLES - 1);
    expect(cycles.for('a', 'server').isBlocked()).toBe(true);
    expect(cycles.for('b', 'server').isBlocked()).toBe(false);
    expect(cycles.for('a', 'other').isBlocked()).toBe(false);

    jest.advanceTimersByTime(CB_CYCLE_COOLDOWN_MS);
    expect(cycles.for('a', 'server').isBlocked()).toBe(false);
  });

  it('gives a cycle back without going below zero', () => {
    const cycles = new UserCycles();
    const counter = cycles.for('a', 'server');
    counter.release();
    for (let i = 0; i < CB_MAX_CYCLES * 2; i++) {
      expect(counter.record()).toBe(false);
      counter.release();
    }
    counter.release();
    expect(spend(cycles, 'a').indexOf(true)).toBe(CB_MAX_CYCLES - 1);
  });

  it('clears one person and server', () => {
    const cycles = new UserCycles();
    spend(cycles, 'a');
    spend(cycles, 'b');
    cycles.clear('a', 'server');

    expect(cycles.for('a', 'server').isBlocked()).toBe(false);
    expect(cycles.for('b', 'server').isBlocked()).toBe(true);
  });

  it('drops counts once their window and cooldown are over', () => {
    const cycles = new UserCycles();
    for (let i = 0; i < 500; i++) cycles.for(`old-${i}`, 'server').record();
    expect(cycles.size).toBe(500);

    jest.advanceTimersByTime(CB_CYCLE_WINDOW_MS - 1);
    cycles.for('recent', 'server').record();
    expect(cycles.size).toBe(501);

    jest.advanceTimersByTime(CB_CYCLE_WINDOW_MS);
    cycles.for('new', 'server').record();
    expect(cycles.size).toBe(2);
  });

  it('keeps no state for a person who is only checked', () => {
    const cycles = new UserCycles();
    cycles.for('a', 'server').isBlocked();
    cycles.for('a', 'server').release();

    expect(cycles.size).toBe(0);
  });
});
