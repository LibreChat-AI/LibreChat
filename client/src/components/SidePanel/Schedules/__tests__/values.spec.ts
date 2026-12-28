import type { TSchedule } from 'librechat-data-provider';
import { buildCadence, buildEnd, getDefaultValues } from '../values';

const row = (over: Partial<TSchedule>): TSchedule => ({
  id: 'sched-1',
  user: 'user-1',
  name: 'Check',
  prompt: 'Check again',
  agent_id: 'agent-1',
  cadence: { frequency: 'daily', hour: 9, minute: 0 },
  timezone: 'Asia/Tokyo',
  target: 'new',
  enabled: true,
  configRevision: 1,
  runCount: 0,
  failureCount: 0,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
  ...over,
});

describe('one-time schedules in the form', () => {
  const at = '2099-07-01T16:30:00.000Z';

  it('opens on the day and time of the schedule zone, and saves the same moment', () => {
    const values = getDefaultValues(row({ cadence: { frequency: 'once', at } }));
    expect(values).toMatchObject({ frequency: 'once', date: '2099-07-02', hour: 1, minute: 30 });
    expect(buildCadence(values)).toEqual({ frequency: 'once', at });
  });

  it('has no cadence without a real date', () => {
    const values = getDefaultValues(row({ cadence: { frequency: 'once', at } }));
    expect(buildCadence({ ...values, date: '' })).toBeNull();
    expect(buildCadence({ ...values, date: '2099-02-31' })).toBeNull();
  });

  it('starts a new one on a time that is still ahead', () => {
    const cadence = buildCadence({ ...getDefaultValues(), frequency: 'once' });
    expect(cadence?.frequency === 'once' && Date.parse(cadence.at) > Date.now()).toBe(true);
  });
});

describe('the last day of a repeating schedule', () => {
  it('includes that whole day in the schedule zone', () => {
    const end = buildEnd({ endDate: '2099-07-02', timezone: 'Asia/Tokyo' });
    expect(end).toBe('2099-07-02T14:59:00.000Z');
    expect(getDefaultValues(row({ endsAt: end ?? undefined })).endDate).toBe('2099-07-02');
  });

  it('is absent when none is chosen', () => {
    expect(buildEnd({ endDate: '', timezone: 'UTC' })).toBeNull();
    expect(getDefaultValues(row({})).endDate).toBe('');
  });
});
