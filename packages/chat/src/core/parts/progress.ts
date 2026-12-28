import type { ToolProgressEvent } from 'librechat-data-provider';

/** The one text that this needs, so that any translator fits. */
type Localize = (key: 'com_ui_progress_of', values: Record<string, string>) => string;

/** What a running tool last said about how far it is. */
export type ToolProgress = Pick<ToolProgressEvent, 'progress' | 'total' | 'message'>;

/** Above it the numbers are sizes rather than steps, which nobody reads. */
const MAX_STEPS = 9999;

function describeCount(
  { progress, total }: ToolProgress,
  localize: Localize,
  language: string,
): string {
  if (total == null || !(total > 0) || !(progress >= 0)) return '';
  const done = Math.min(progress, total);
  const countsSteps =
    Number.isInteger(done) && Number.isInteger(total) && total > 1 && total <= MAX_STEPS;
  /** Out of 100 is a percentage in all but name. */
  if (countsSteps && total !== 100) {
    return localize('com_ui_progress_of', {
      0: done.toLocaleString(language),
      1: total.toLocaleString(language),
    });
  }
  return new Intl.NumberFormat(language, { style: 'percent' }).format(done / total);
}

/** "5 of 12 · Reading sales.csv", as much of it as the tool said. Empty if that is nothing. */
export function describeProgress(
  progress: ToolProgress | null,
  localize: Localize,
  language: string,
): string {
  if (!progress) return '';
  return [describeCount(progress, localize, language), progress.message]
    .filter(Boolean)
    .join(' · ');
}
