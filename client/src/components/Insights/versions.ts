import { INSIGHTS_VERSION_MARKER_LIMIT } from 'librechat-data-provider';
import type { TInsightsAgentVersion, TInsightsResponse } from 'librechat-data-provider';
import type { BarNote } from '@librechat/client';
import type { useLocalize } from '~/hooks';
import { parseValidDate } from './dates';

type VersionBucket = {
  inUse: number | null;
  savedBefore: number | null;
  lastSaved: number | null;
  earlierSaved: number;
  marked: boolean;
  restored: boolean;
};

function bucketKey(instant: Date, timeZone: string, hourly: boolean): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(instant);
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? '';
  const day = `${part('year')}-${part('month')}-${part('day')}`;
  return hourly ? `${day}T${part('hour')}` : day;
}

/** A restore has no saved date, so a restored older version only shows on the current bucket. */
type Range = Pick<TInsightsResponse['range'], 'from' | 'to'>;

function within(range?: Range) {
  const from = parseValidDate(range?.from);
  const to = parseValidDate(range?.to);
  return (saved: Date) => (!from || saved >= from) && (!to || saved <= to);
}

export function savedWithin(versions: TInsightsAgentVersion[], range: Range): boolean {
  const inRange = within(range);
  return versions.some(({ savedAt }) => {
    const saved = parseValidDate(savedAt);
    return saved != null && inRange(saved);
  });
}

export function getVersionBuckets(
  timeline: Array<{ date: string }>,
  versions: TInsightsAgentVersion[],
  timeZone: string,
  now: Date = new Date(),
  limit: number = INSIGHTS_VERSION_MARKER_LIMIT,
  range?: Range,
): VersionBucket[] {
  const hourly = timeline.some(({ date }) => date.includes('T'));
  const inRange = within(range);
  const end = parseValidDate(range?.to);
  const dated = versions
    .flatMap((version) => {
      const saved = parseValidDate(version.savedAt);
      if (!saved) {
        return [];
      }
      return [
        {
          version: version.version,
          bucket: bucketKey(saved, timeZone, hourly),
          inRange: inRange(saved),
          afterRange: end != null && saved > end,
        },
      ];
    })
    .sort((left, right) => left.version - right.version);
  const latest = Math.max(...versions.map(({ version }) => version));
  const active = versions.find((version) => version.active)?.version ?? null;
  const current = bucketKey(now, timeZone, hourly);
  const changedSince = dated.some(({ afterRange }) => afterRange);
  const savedIn = (date: string) =>
    dated.filter((version) => version.inRange && version.bucket === date);
  const marked = new Set(
    timeline
      .map(({ date }) => date)
      .filter((date) => savedIn(date).length > 0)
      .slice(-limit),
  );
  return timeline.map(({ date }) => {
    const live = date === current && !changedSince;
    const restored = live && active != null && active !== latest;
    const savedBy = dated.filter((version) => !version.afterRange && version.bucket <= date);
    const savedThen = savedIn(date);
    return {
      inUse: live ? active : null,
      savedBefore: live ? null : (savedBy.at(-1)?.version ?? null),
      lastSaved: savedThen.at(-1)?.version ?? null,
      earlierSaved: Math.max(0, savedThen.length - 1),
      marked: marked.has(date),
      restored,
    };
  });
}

export function getVersionNotes(
  buckets: VersionBucket[],
  localize: ReturnType<typeof useLocalize>,
): Array<BarNote | null> {
  return buckets.map(({ inUse, savedBefore, lastSaved, earlierSaved, marked, restored }) => {
    if (inUse == null && savedBefore == null && lastSaved == null) return null;
    let version = localize('com_insights_version_last_saved', { versionNumber: savedBefore });
    if (inUse != null) {
      version = restored
        ? localize('com_insights_version_restored', { versionNumber: inUse })
        : localize('com_ui_agent_version_title', { versionNumber: inUse });
    }
    if (lastSaved == null) return { label: version };
    const saved =
      earlierSaved > 0
        ? localize('com_insights_version_saved_earlier', {
            versionNumber: lastSaved,
            earlier: earlierSaved,
          })
        : localize('com_insights_version_saved_marker', { versionNumber: lastSaved });
    return {
      label: restored ? [saved, version].join(' · ') : saved,
      ...(marked && { tag: localize('com_insights_version_tag', { versionNumber: lastSaved }) }),
    };
  });
}
