import { memo, useId } from 'react';
import type { TArtifactEntry } from 'librechat-data-provider';
import type { ComponentProps } from 'react';
import type { FormattedActivity } from '~/components/Projects/format';
import type { TranslationKeys } from '~/hooks';
import GuardedLink from '~/components/Workspace/Page/GuardedLink';
import { useGetStartupConfig } from '~/data-provider';
import useLocalize from '~/hooks/useLocalize';
import { artifactPath } from '../links';
import { KINDS } from '../kinds';
import Menu from './Menu';

/** One artifact of the library: what it is, whose it is and when it last changed. */
function Row({
  entry,
  changed,
  isAsking,
  onAsk,
}: {
  entry: TArtifactEntry;
  changed: FormattedActivity | null;
} & Pick<ComponentProps<typeof Menu>, 'isAsking' | 'onAsk'>) {
  const localize = useLocalize();
  const { data: startup } = useGetStartupConfig();
  const isLive = !entry.records && entry.isLive && startup?.exhibitsLive !== undefined;
  const id = useId();
  const { label, icon: Icon } = KINDS[entry.kind];
  const facts = [
    localize(label),
    ...(entry.records ? [localize('com_ui_exhibit_records_mark')] : []),
    ...(isLive ? [localize('com_ui_exhibit_live_mark')] : []),
    localize('com_ui_exhibit_version', { 0: entry.currentVersion }),
    ...(entry.owner ? [entry.owner] : []),
  ];
  /** Who can open it besides the people it was given to. While it is archived, its link is off. */
  const marks: TranslationKeys[] = [];
  if (entry.everyone) {
    marks.push('com_ui_exhibit_everyone');
  }
  if (entry.isLinked && entry.archivedAt == null) {
    marks.push('com_ui_exhibit_public_mark');
  }
  return (
    <div
      data-artifact={entry.artifactId}
      className="group hover:bg-surface-hover focus-within:bg-surface-hover relative flex items-center gap-1 rounded-lg pe-2"
    >
      <GuardedLink
        to={artifactPath(entry.artifactId)}
        aria-labelledby={`${id}-title`}
        aria-describedby={changed ? `${id}-facts ${id}-changed` : `${id}-facts`}
        className="focus-visible:ring-text-primary flex h-14 min-w-0 flex-1 items-center gap-3 rounded-lg px-3 text-start focus-visible:ring-2 focus-visible:outline-hidden focus-visible:ring-inset"
      >
        <Icon className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
        <span className="flex min-w-0 flex-1 flex-col">
          <span id={`${id}-title`} dir="auto" className="text-text-primary truncate text-sm">
            {entry.title}
          </span>
          <span
            id={`${id}-facts`}
            className="text-text-secondary flex min-w-0 items-center gap-2 text-xs"
          >
            <span className="truncate">{facts.join(' · ')}</span>
            {marks.map((mark) => (
              <span
                key={mark}
                className="bg-surface-tertiary text-text-primary shrink-0 rounded-full px-2"
              >
                {localize(mark)}
              </span>
            ))}
          </span>
        </span>
        {changed && (
          <time
            id={`${id}-changed`}
            dateTime={changed.raw}
            className="text-text-secondary shrink-0 text-xs whitespace-nowrap tabular-nums"
          >
            {changed.label}
          </time>
        )}
      </GuardedLink>
      <Menu listed artifact={entry} isAsking={isAsking} onAsk={onAsk} />
    </div>
  );
}

export default memo(Row);
