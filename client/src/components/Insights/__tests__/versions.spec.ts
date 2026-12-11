import type { TInsightsAgentVersion } from 'librechat-data-provider';
import type { useLocalize } from '~/hooks';
import { getVersionBuckets, getVersionNotes } from '../versions';

const days = ['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04'].map((date) => ({ date }));
const version = (
  number: number,
  savedAt: string | null,
  active = false,
): TInsightsAgentVersion => ({ agentId: 'agent-1', version: number, savedAt, active });

describe('getVersionBuckets', () => {
  it('shows the latest version saved by each day and marks save days', () => {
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
      { inUse: 1, lastSaved: null, earlierSaved: 0, marked: false, restored: false },
      { inUse: 3, lastSaved: 3, earlierSaved: 1, marked: true, restored: false },
      { inUse: 3, lastSaved: null, earlierSaved: 0, marked: false, restored: false },
      { inUse: 3, lastSaved: null, earlierSaved: 0, marked: false, restored: false },
    ]);
  });

  it("shows a restored older version on today's point only", () => {
    const result = getVersionBuckets(
      days,
      [version(1, '2026-09-20T10:00:00.000Z', true), version(2, '2026-10-01T10:00:00.000Z')],
      'UTC',
      new Date('2026-10-04T18:00:00.000Z'),
    );
    expect(result.map(({ inUse, restored }) => [inUse, restored])).toEqual([
      [2, false],
      [2, false],
      [2, false],
      [1, true],
    ]);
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
    expect(result.map(({ inUse, marked }) => [inUse, marked])).toEqual([
      [1, false],
      [2, true],
      [1, false],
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
      { label: 'com_ui_agent_version_title:1' },
      {
        label: 'com_insights_version_saved_marker:2 · com_insights_version_restored:1',
        tag: 'com_insights_version_tag:2',
      },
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
