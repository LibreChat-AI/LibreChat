import { SCHEDULE_PROMPT_MAX } from 'librechat-data-provider';
import { readRepetition, readScheduleEnd, readScheduleRequest } from '../schedule';

const base = { name: 'Check', prompt: 'Check again' };
const read = (args: Record<string, unknown>) =>
  readScheduleRequest('create_schedule', { ...base, ...args });

describe('readScheduleRequest', () => {
  test('reads each kind of time and the place', () => {
    expect(read({ in_minutes: 120 })).toEqual({ ...base, minutes: 120, here: false });
    expect(read({ at: '2099-07-01T09:00', timezone: 'Asia/Tokyo', where: 'this_chat' })).toEqual({
      ...base,
      at: '2099-07-01T09:00',
      timezone: 'Asia/Tokyo',
      here: true,
    });
    expect(read({ cron: '0 9 * * *', where: 'new_chat' })).toEqual({
      ...base,
      cron: '0 9 * * *',
      here: false,
    });
    expect(read({ cron: '0 9 * * *', until: '2099-07-01T09:00' })?.until).toBe('2099-07-01T09:00');
    expect(read({ cron: '0 9 * * *', from: '2099-01-15T00:00', max_runs: 10 })).toMatchObject({
      from: '2099-01-15T00:00',
      maxRuns: 10,
    });
  });

  test.each([
    ['a field it does not know', { in_minutes: 5, mcpStrict: true }],
    ['an end for a single run', { in_minutes: 5, until: '2099-07-01T09:00' }],
    ['a start for a single run', { in_minutes: 5, from: '2099-07-01T09:00' }],
    ['a number of runs for a single run', { in_minutes: 5, max_runs: 3 }],
    ['a number of runs of another type', { cron: '0 9 * * *', max_runs: '3' }],
    ['a start that hides text', { cron: '0 9 * * *', from: '2099-07-01\u202e' }],
    ['an end that hides text', { cron: '0 9 * * *', until: '2099-07-01\u202e' }],
    ['no time', {}],
    ['two times', { in_minutes: 5, at: '2099-07-01T09:00' }],
    ['a time of another type', { in_minutes: '5' }],
    ['a place it does not know', { in_minutes: 5, where: 'elsewhere' }],
    ['a zone that hides text', { in_minutes: 5, timezone: 'UTC\u202e' }],
    ['a zone that is too long', { in_minutes: 5, timezone: 'x'.repeat(101) }],
    [
      'a prompt longer than the server takes',
      { prompt: 'x'.repeat(SCHEDULE_PROMPT_MAX + 1), in_minutes: 5 },
    ],
    ['a name of another type', { in_minutes: 5, name: 1 }],
  ])('reads nothing from a call with %s', (_name, args) => {
    expect(read(args)).toBeUndefined();
  });

  test('reads no other tool', () => {
    expect(readScheduleRequest('list_schedules', { ...base, in_minutes: 5 })).toBeUndefined();
    expect(readScheduleRequest('create_schedule', undefined)).toBeUndefined();
  });
});

describe('readRepetition', () => {
  const daily = { ...base, here: false, cron: '0 9 * * *' };

  test("is in the call's zone, or the reader's", () => {
    const hour = (zone: string, timezone?: string) =>
      readRepetition({ ...daily, timezone }, zone)?.runs[0].getUTCHours();
    expect(hour('UTC')).toBe(9);
    expect(hour('UTC', 'Asia/Tokyo')).toBe(0);
  });

  test('stops at the end of the call', () => {
    const at = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const until = (time: string) => ({ ...daily, cron: '*/20 * * * *', until: `${at} ${time}` });
    expect(readRepetition(until('12:00'), 'UTC')?.runs).toHaveLength(3);
    expect(readRepetition({ ...until('12:00'), until: '2020-01-01T00:00' }, 'UTC')?.runs).toEqual(
      [],
    );
  });

  test('begins at the start of the call, and names no more runs than it has', () => {
    const later = { ...daily, from: '2099-01-15T00:00' };
    expect(readRepetition(later, 'Asia/Tokyo')?.runs).toEqual([
      new Date('2099-01-15T00:00:00.000Z'),
    ]);
    const often = { ...daily, cron: '*/20 * * * *' };
    expect(readRepetition({ ...often, maxRuns: 2 }, 'UTC')?.runs).toHaveLength(2);
    expect(readRepetition({ ...often, maxRuns: 9 }, 'UTC')?.runs).toHaveLength(3);
  });

  test('says what an unusual expression amounts to', () => {
    const often = readRepetition({ ...daily, cron: '*/20 9 * * *' }, 'UTC');
    expect(often).toMatchObject({ gap: 20, cadence: { frequency: 'cron' } });
    expect(often?.runs).toHaveLength(3);
  });

  test('is unknown where the expression or the zone says nothing', () => {
    expect(readRepetition({ ...daily, cron: 'daily' }, 'UTC')).toBeUndefined();
    expect(readRepetition({ ...daily, timezone: 'Mars/Base' }, 'UTC')).toBeUndefined();
  });
});

describe('what a card that asks for tools reads', () => {
  test('the tools the agent names, and no call whose names hide something', () => {
    const needs = { tools: ['web_search'], why: 'To look it up' };
    expect(read({ in_minutes: 5, needs })?.needs).toEqual(needs);
    expect(read({ in_minutes: 5, needs: { tools: ['web\u202e_search'] } })).toBeUndefined();
    expect(read({ in_minutes: 5, needs: { tools: [] } })).toBeUndefined();
  });

  test('when the last run is', () => {
    jest.useFakeTimers().setSystemTime(new Date('2099-01-01T00:00:00Z'));
    const end = (args: Record<string, unknown>, days?: number) =>
      readScheduleEnd({ ...read(args)!, days }, 'UTC')
        ?.toISOString()
        .slice(0, 16);
    const cron = '0 9 * * *';
    expect(end({ in_minutes: 120 })).toBe('2099-01-01T02:00');
    expect(end({ at: '2099-02-01T09:00', timezone: 'Asia/Tokyo' })).toBe('2099-02-01T00:00');
    expect(end({ cron })).toBeUndefined();
    expect(end({ cron, max_runs: 3 })).toBe('2099-01-03T09:00');
    expect(end({ cron, from: '2099-03-01T00:00', max_runs: 1 })).toBe('2099-03-01T09:00');
    expect(end({ cron, max_runs: 9, until: '2099-01-05T00:00' })).toBe('2099-01-05T00:00');
    expect(end({ cron }, 90)).toBe('2099-04-01T00:00');
    expect(end({ at: 'not-a-date' })).toBeUndefined();
    expect(end({ cron, until: 'not-a-date' })).toBeUndefined();
    expect(end({ cron, from: 'not-a-date', max_runs: 3 })).toBeUndefined();
    expect(end({ in_minutes: 1e15 })).toBeUndefined();
    jest.useRealTimers();
  });
});
