import { INSIGHTS_VERSION_MARKER_LIMIT } from 'librechat-data-provider';
import type { TInsightsAgentVersion } from 'librechat-data-provider';
import type { useLocalize } from '~/hooks';
import { getVersionBuckets, getVersionNotes } from '../versions';

const days = ['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04'].map((date) => ({ date }));
const version = (
  number: number,
  savedAt: string | null,
  active = false,
): TInsightsAgentVersion => ({ agentId: 'agent-1', version: number, savedAt, active });

const past = {
  inUse: null,
  lastSaved: null,
  earlierSaved: 0,
  marked: false,
  restored: false,
};

describe('getVersionBuckets', () => {
  it('gives the latest version saved by each past day and marks save days', () => {
    const result = getVersionBuckets(
      days,
      [
        version(1, '2026-09-20T10:00:00.000Z'),
        version(2, '2026-10-02T10:00:00.000Z'),
        version(3, '2026-10-02T15:00:00.000Z', true),
        version(4, null),
      ],
      'UTC',
      new Date('2026-12-01T00:00:00.000Z'),
    );
    expect(result).toEqual([
      { ...past, savedBefore: 1 },
      { ...past, savedBefore: 3, lastSaved: 3, earlierSaved: 1, marked: true },
      { ...past, savedBefore: 3 },
      { ...past, savedBefore: 3 },
    ]);
  });

  it('names the version in use on the current point only', () => {
    const result = getVersionBuckets(
      days,
      [version(1, '2026-09-20T10:00:00.000Z', true), version(2, '2026-10-01T10:00:00.000Z')],
      'UTC',
      new Date('2026-10-04T18:00:00.000Z'),
    );
    expect(
      result.map(({ inUse, savedBefore, restored }) => [inUse, savedBefore, restored]),
    ).toEqual([
      [null, 2, false],
      [null, 2, false],
      [null, 2, false],
      [1, null, true],
    ]);
  });

  it('calls the newest version no restored one when its save has no date', () => {
    const result = getVersionBuckets(
      days,
      [version(1, '2026-09-20T10:00:00.000Z'), version(2, null, true)],
      'UTC',
      new Date('2026-10-04T18:00:00.000Z'),
    );
    expect(result.at(-1)).toMatchObject({ inUse: 2, restored: false });
  });

  it('marks only the last days with saved versions', () => {
    const week = Array.from({ length: 7 }, (_, index) => ({ date: `2026-10-0${index + 1}` }));
    const saves = week.map(({ date }, index) => version(index + 1, `${date}T10:00:00.000Z`));
    const result = getVersionBuckets(week, saves, 'UTC', new Date('2026-12-01T00:00:00.000Z'), 5);
    expect(result.map(({ marked }) => marked)).toEqual([
      false,
      false,
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(result[0].lastSaved).toBe(1);
  });

  it('places a save in the hour of an hourly timeline', () => {
    const hours = ['2026-10-01T09', '2026-10-01T10', '2026-10-01T11'].map((date) => ({ date }));
    const result = getVersionBuckets(
      hours,
      [version(1, '2026-09-20T10:00:00.000Z', true), version(2, '2026-10-01T10:40:00.000Z')],
      'UTC',
      new Date('2026-10-01T11:05:00.000Z'),
    );
    expect(result.map(({ savedBefore, marked }) => [savedBefore, marked])).toEqual([
      [1, false],
      [2, true],
      [null, false],
    ]);
  });

  it('leaves out of the marks a save in the first hour before the period starts', () => {
    const hours = ['2026-10-01T10', '2026-10-01T11'].map((date) => ({ date }));
    const result = getVersionBuckets(
      hours,
      [version(1, '2026-10-01T10:10:00.000Z'), version(2, '2026-10-01T11:20:00.000Z')],
      'UTC',
      new Date('2026-12-01T00:00:00.000Z'),
      INSIGHTS_VERSION_MARKER_LIMIT,
      { from: '2026-10-01T10:45:00.000Z', to: '2026-10-01T11:45:00.000Z' },
    );
    expect(
      result.map(({ savedBefore, lastSaved, marked }) => [savedBefore, lastSaved, marked]),
    ).toEqual([
      [1, null, false],
      [2, 2, true],
    ]);
  });

  it('names no version saved after the period ends in its last hour', () => {
    const hours = ['2026-10-01T10', '2026-10-01T11'].map((date) => ({ date }));
    const result = getVersionBuckets(
      hours,
      [version(1, '2026-10-01T10:10:00.000Z'), version(2, '2026-10-01T11:55:00.000Z')],
      'UTC',
      new Date('2026-12-01T00:00:00.000Z'),
      INSIGHTS_VERSION_MARKER_LIMIT,
      { from: '2026-10-01T10:00:00.000Z', to: '2026-10-01T11:45:00.000Z' },
    );
    expect(result.map(({ savedBefore, lastSaved }) => [savedBefore, lastSaved])).toEqual([
      [1, 1],
      [1, null],
    ]);
  });

  it('names the version saved by the end of the period in its last hour, not one in use since', () => {
    const hours = ['2026-10-01T10', '2026-10-01T11'].map((date) => ({ date }));
    const result = getVersionBuckets(
      hours,
      [version(1, '2026-10-01T10:10:00.000Z'), version(2, '2026-10-01T11:55:00.000Z', true)],
      'UTC',
      new Date('2026-10-01T11:58:00.000Z'),
      INSIGHTS_VERSION_MARKER_LIMIT,
      { from: '2026-10-01T10:00:00.000Z', to: '2026-10-01T11:45:00.000Z' },
    );
    expect(
      result.map(({ inUse, savedBefore, restored }) => [inUse, savedBefore, restored]),
    ).toEqual([
      [null, 1, false],
      [null, 1, false],
    ]);
  });

  it('places a save on the calendar day of the selected time zone', () => {
    const marked = (timeZone: string) =>
      getVersionBuckets(
        days,
        [version(1, '2026-10-03T23:30:00.000Z')],
        timeZone,
        new Date('2026-12-01T00:00:00.000Z'),
      ).map(({ marked }) => marked);
    expect(marked('Europe/Lisbon')).toEqual([false, false, false, true]);
    expect(marked('UTC')).toEqual([false, false, true, false]);
  });
});

describe('getVersionNotes', () => {
  const localize: ReturnType<typeof useLocalize> = (key, options) =>
    `${key}:${options?.versionNumber}`;

  it('names a version saved and the older one restored on the same day', () => {
    const versions = [
      version(1, '2026-09-20T10:00:00.000Z', true),
      version(2, '2026-10-04T10:00:00.000Z'),
    ];
    const now = new Date('2026-10-04T18:00:00.000Z');
    const notes = getVersionNotes(getVersionBuckets(days, versions, 'UTC', now), localize);
    expect(notes.slice(2)).toEqual([
      { label: 'com_insights_version_last_saved:1' },
      {
        label: 'com_insights_version_saved_marker:2 · com_insights_version_restored:1',
        tag: 'com_insights_version_tag:2',
      },
    ]);
  });

  it('names the running version today and the last one saved on the days before', () => {
    const versions = [version(1, '2026-10-01T10:00:00.000Z', true)];
    const now = new Date('2026-10-04T18:00:00.000Z');
    const notes = getVersionNotes(getVersionBuckets(days, versions, 'UTC', now), localize);
    expect(notes.slice(2)).toEqual([
      { label: 'com_insights_version_last_saved:1' },
      { label: 'com_ui_agent_version_title:1' },
    ]);
  });

  it('names no current version when none matches the running agent, but keeps its saves', () => {
    const now = new Date('2026-10-04T18:00:00.000Z');
    const notesFor = (savedAt: string) =>
      getVersionNotes(getVersionBuckets(days, [version(1, savedAt)], 'UTC', now), localize);
    expect(notesFor('2026-10-03T10:00:00.000Z').slice(2)).toEqual([
      { label: 'com_insights_version_saved_marker:1', tag: 'com_insights_version_tag:1' },
      null,
    ]);
    expect(notesFor('2026-10-04T10:00:00.000Z').at(-1)).toEqual({
      label: 'com_insights_version_saved_marker:1',
      tag: 'com_insights_version_tag:1',
    });
  });
});
