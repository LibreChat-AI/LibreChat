import { memo, useId } from 'react';
import { Link } from 'react-router-dom';
import type { TChatProject } from 'librechat-data-provider';
import type { FormattedActivity } from './format';
import ActivityDate from '~/components/Conversations/ActivityDate';
import GuardedLink from '~/components/Workspace/Page/GuardedLink';
import { isPlainClick, projectPath } from './links';
import { OverflowTooltip } from '~/components/ui';
import { ProjectIcon } from './icon';
import { cn } from '~/utils';

type ProjectListRowProps = {
  project: TChatProject;
  activity: FormattedActivity | null;
};

/** One flat project row on `/workspace/projects`: its name, and its date at the end. Opening the
 *  project is the row's only action. */
export const ProjectListRow = memo(function ProjectListRow({
  project,
  activity,
}: ProjectListRowProps) {
  const path = projectPath(project._id);

  return (
    <OverflowTooltip
      description={project.name}
      side="top"
      render={
        <GuardedLink
          to={path}
          className="hover:bg-surface-hover focus-visible:ring-text-primary duration-theme-fast flex h-11 w-full min-w-0 items-center gap-3 rounded-lg px-3 text-start transition-colors focus-visible:ring-2 focus-visible:outline-hidden focus-visible:ring-inset"
        >
          <span
            data-overflow-target=""
            dir="auto"
            className="text-text-primary min-w-0 flex-1 truncate text-sm"
          >
            {project.name}
          </span>
          {project.owner ? (
            <span dir="auto" className="text-text-secondary max-w-[40%] shrink-0 truncate text-xs">
              {project.owner}
            </span>
          ) : null}
          {activity && <ActivityDate date={activity} />}
        </GuardedLink>
      }
    />
  );
});

type ProjectRowProps = ProjectListRowProps & {
  sharedBy?: string;
  active: boolean;
  onSelect: (id: string) => void;
};

function ProjectRow({ project, activity, sharedBy, active, onSelect }: ProjectRowProps) {
  const descriptionId = useId();
  const path = projectPath(project._id);

  return (
    <OverflowTooltip
      description={project.name}
      side="right"
      render={
        <Link
          to={path}
          aria-label={project.name}
          aria-describedby={descriptionId}
          aria-current={active ? 'page' : undefined}
          className={cn(
            'focus-visible:ring-text-primary duration-theme-fast flex w-full min-w-0 items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-start transition-colors focus-visible:ring-2 focus-visible:outline-hidden focus-visible:ring-inset',
            active ? 'bg-surface-nav-selected' : 'hover:bg-surface-nav-hover',
          )}
          onClick={(event) => {
            if (!isPlainClick(event)) {
              return;
            }
            event.preventDefault();
            onSelect(project._id);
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
          <span
            id={descriptionId}
            className="text-text-tertiary max-w-[40%] shrink-0 truncate text-xs"
          >
            {sharedBy ? (
              <>
                <span aria-hidden="true">{project.owner}</span>
                <span className="sr-only">{sharedBy}</span>
              </>
            ) : (
              activity && <ActivityDate date={activity} />
            )}
          </span>
        </Link>
      }
    />
  );
}

export default memo(ProjectRow);
