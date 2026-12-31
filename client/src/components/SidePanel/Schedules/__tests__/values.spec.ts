import type { TSchedule } from 'librechat-data-provider';
import { buildBounds, buildCadence, getDefaultValues } from '../values';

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

describe('the bounds of a repeating schedule', () => {
  const zone = 'Asia/Tokyo';
  const none = { startsAt: null, endsAt: null, maxRuns: null };
  const values = {
    startDate: '',
    ends: 'never',
    endDate: '',
    maxRuns: null,
    timezone: zone,
  } as const;

  it('include the whole first and last day in the schedule zone', () => {
    const bounds = buildBounds({
      ...values,
      startDate: '2099-07-01',
      ends: 'date',
      endDate: '2099-07-02',
    });
    expect(bounds).toEqual({
      startsAt: '2099-06-30T15:00:00.000Z',
      endsAt: '2099-07-02T14:59:00.000Z',
      maxRuns: null,
    });
    const { startsAt, endsAt } = bounds;
    expect(
      getDefaultValues(row({ startsAt: startsAt ?? undefined, endsAt: endsAt ?? undefined })),
    ).toMatchObject({ startDate: '2099-07-01', ends: 'date', endDate: '2099-07-02' });
  });

  it('starts at the first moment of a day whose midnight a clock change skips', () => {
    const bounds = buildBounds({ ...values, startDate: '2026-04-24', timezone: 'Africa/Cairo' });
    expect(bounds.startsAt).toBe('2026-04-23T22:00:00.000Z');
  });

  it('leaves out what does not end it, though the field still holds it', () => {
    const held = { ...values, endDate: '2099-07-02', maxRuns: 5 };
    expect(buildBounds(held)).toEqual(none);
    expect(buildBounds({ ...held, ends: 'count' })).toEqual({ ...none, maxRuns: 5 });
    expect(buildBounds({ ...held, ends: 'both' })).toMatchObject({
      endsAt: '2099-07-02T14:59:00.000Z',
      maxRuns: 5,
    });
  });

  it('are read back as what ends it', () => {
    const endsAt = '2099-07-02T14:59:00.000Z';
    expect(getDefaultValues(row({}))).toMatchObject({ startDate: '', ends: 'never', endDate: '' });
    expect(getDefaultValues(row({ maxRuns: 3 }))).toMatchObject({ ends: 'count', maxRuns: 3 });
    expect(getDefaultValues(row({ endsAt, maxRuns: 3 })).ends).toBe('both');
  });
});
