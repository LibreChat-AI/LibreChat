import { memo, useId } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { TChatProject } from 'librechat-data-provider';
import type { FormattedActivity } from './format';
import { useAskBeforeLeaving } from '~/components/Workspace/Page/guard';
import GuardedLink from '~/components/Workspace/Page/GuardedLink';
import useRevealChat from '~/hooks/Nav/useRevealChat';
import { OverflowTooltip } from '~/components/ui';
import { projectPath } from './links';
import { ProjectIcon } from './icon';
import { cn } from '~/utils';

type ProjectListRowProps = {
  project: TChatProject;
  /** The localized chat count, e.g. "14 chats" or "1 chat". */
  count: string;
  description?: string;
  activity: FormattedActivity | null;
};

/** One flat project row on `/workspace/projects`: icon, one-line name, secondary count and
 *  description line, and date column on the right. Opening the project is the row's only action. */
export const ProjectListRow = memo(function ProjectListRow({
  project,
  count,
  description,
  activity,
}: ProjectListRowProps) {
  const path = projectPath(project._id);
  const trimmedDescription = description?.trim();

  return (
    <OverflowTooltip
      description={project.name}
      side="top"
      render={
        <GuardedLink
          to={path}
          className="border-border-light hover:bg-surface-hover focus-visible:ring-text-primary duration-theme-fast flex w-full min-w-0 items-center gap-3 border-b px-2 py-3 text-start transition-colors focus-visible:ring-2 focus-visible:outline-hidden focus-visible:ring-inset"
        >
          <ProjectIcon className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1">
            <span
              data-overflow-target=""
              dir="auto"
              className="text-text-primary block truncate text-sm font-medium"
            >
              {project.name}
            </span>
            <span className="text-text-secondary mt-0.5 block truncate text-xs tabular-nums">
              {count}
              {trimmedDescription ? (
                <>
                  {' · '}
                  <span dir="auto">{trimmedDescription}</span>
                </>
              ) : null}
            </span>
          </span>
          {activity ? (
            <time
              dateTime={activity.raw}
              className="text-text-secondary shrink-0 text-xs whitespace-nowrap tabular-nums"
            >
              {activity.label}
            </time>
          ) : null}
        </GuardedLink>
      }
    />
  );
});

type ProjectRowProps = {
  project: TChatProject;
  /** Compact formatted count displayed in the trailing slot, e.g. "14". */
  compactCount: string;
  /** Full localized chat count for assistive technology, e.g. "14 chats". */
  count: string;
  active: boolean;
};

/** One project in the side panel: its mark, name, and trailing chat count.
 *  The whole row opens the project; on a phone the drawer closes first, as picking a chat does. */
function ProjectRow({ project, compactCount, count, active }: ProjectRowProps) {
  const navigate = useNavigate();
  const askBeforeLeaving = useAskBeforeLeaving();
  const reveal = useRevealChat();
  const countId = useId();
  const path = projectPath(project._id);

  return (
    <OverflowTooltip
      description={project.name}
      side="right"
      render={
        <Link
          to={path}
          aria-label={project.name}
          aria-describedby={countId}
          aria-current={active ? 'page' : undefined}
          className={cn(
            'focus-visible:ring-text-primary duration-theme-fast flex w-full min-w-0 items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-start transition-colors focus-visible:ring-2 focus-visible:outline-hidden focus-visible:ring-inset',
            active ? 'bg-surface-nav-selected' : 'hover:bg-surface-nav-hover',
          )}
          onClick={(event) => {
            if (
              event.button !== 0 ||
              event.metaKey ||
              event.ctrlKey ||
              event.shiftKey ||
              event.altKey
            ) {
              return;
            }
            event.preventDefault();
            askBeforeLeaving(() => reveal(() => navigate(path)));
          }}
        >
          <ProjectIcon className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
          <span
            data-overflow-target=""
            dir="auto"
            className={cn(
              'text-text-primary min-w-0 flex-1 truncate text-sm',
              active ? 'font-medium' : 'font-normal',
            )}
          >
            {project.name}
          </span>
          <span className="text-text-tertiary shrink-0 text-xs tabular-nums" aria-hidden="true">
            {compactCount}
          </span>
          <span id={countId} className="sr-only">
            {count}
          </span>
        </Link>
      }
    />
  );
}

export default memo(ProjectRow);
