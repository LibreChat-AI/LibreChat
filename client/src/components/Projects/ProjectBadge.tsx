import { memo, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { useLostProject, useProjectQuery } from '~/data-provider';
import { useLocalize, useProjectsAccess } from '~/hooks';
import { isNotFoundError } from '~/utils/errors';
import { projectPath } from './links';
import { ProjectIcon } from './icon';

function ProjectBadge({ projectId }: { projectId: string }) {
  const localize = useLocalize();
  const { canUse } = useProjectsAccess();
  const { data: project, isError, isFetching, error } = useProjectQuery(projectId);
  const leave = useLostProject();
  const isLost = isError && !isFetching && isNotFoundError(error);
  useEffect(() => {
    if (isLost) {
      leave(projectId);
    }
  }, [isLost, leave, projectId]);
  const name = project?.name ?? localize('com_ui_project');
  if (!canUse || isLost) {
    return null;
  }

  return (
    <div className="pointer-events-none absolute inset-x-0 top-12 z-5 flex justify-center px-3 md:top-14">
      <Link
        to={projectPath(projectId)}
        className="border-border-light bg-surface-secondary text-text-secondary hover:bg-surface-hover hover:text-text-primary focus-visible:ring-text-primary pointer-events-auto inline-flex h-7 max-w-full items-center gap-1.5 rounded-full border ps-2.5 pe-3 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:outline-hidden"
        aria-label={localize('com_ui_project_open_workspace', { name })}
      >
        <ProjectIcon className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="truncate">{name}</span>
      </Link>
    </div>
  );
}

export default memo(ProjectBadge);
