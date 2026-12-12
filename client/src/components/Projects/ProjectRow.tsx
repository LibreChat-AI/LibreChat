import { memo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { TChatProject } from 'librechat-data-provider';
import type { ProjectDialogOpener } from './ProjectActions';
import { useAskBeforeLeaving } from '~/components/Workspace/Page/guard';
import useRevealChat from '~/hooks/Nav/useRevealChat';
import { cn, rowActionSlotClasses } from '~/utils';
import ProjectActions from './ProjectActions';
import { projectPath } from './links';
import { ProjectIcon } from './icon';

/** One project in the side panel: its mark and name, how many chats it holds, and its menu.
 *  The whole row opens the project; on a phone the drawer closes first, as picking a chat does. */
function ProjectRow({
  project,
  count,
  active,
  onEdit,
  onDelete,
}: {
  project: TChatProject;
  /** The localized chat count. */
  count: string;
  active: boolean;
  onEdit: ProjectDialogOpener;
  onDelete: ProjectDialogOpener;
}) {
  const navigate = useNavigate();
  const askBeforeLeaving = useAskBeforeLeaving();
  const reveal = useRevealChat();
  const [menuOpen, setMenuOpen] = useState(false);
  const path = projectPath(project._id);
  return (
    <div
      className={cn(
        'group relative rounded-lg',
        active ? 'bg-surface-nav-selected' : 'hover:bg-surface-nav-hover',
      )}
    >
      <Link
        to={path}
        aria-label={project.name}
        aria-current={active ? 'page' : undefined}
        className="focus-visible:ring-ring-primary absolute inset-0 z-0 rounded-lg focus:outline-hidden focus-visible:ring-2"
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
      />
      <div className="pointer-events-none flex items-center gap-2.5 px-3 py-1.5">
        <ProjectIcon className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
        <span className="text-text-primary min-w-0 flex-1 truncate text-sm font-medium">
          {project.name}
        </span>
        <span
          className={cn(
            'text-text-tertiary no-touch:group-focus-within:hidden no-touch:group-hover:hidden shrink-0 text-xs tabular-nums',
            menuOpen && 'hidden',
          )}
        >
          {count}
        </span>
        <div className={cn(rowActionSlotClasses({ open: menuOpen }), 'pointer-events-auto z-10')}>
          <ProjectActions
            project={project}
            onEdit={onEdit}
            onDelete={onDelete}
            reveal={true}
            onOpenChange={setMenuOpen}
          />
        </div>
      </div>
    </div>
  );
}

export default memo(ProjectRow);
