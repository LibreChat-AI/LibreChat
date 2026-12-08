import { Navigate } from 'react-router-dom';
import type { ReactNode } from 'react';
import WorkspaceShell from '~/components/Workspace/Shell';
import { useLocalize, useProjectsAccess } from '~/hooks';
import ProjectWorkspace from './ProjectWorkspace';
import ProjectsView from './ProjectsView';

/** Sends a role without Chat Projects to a new chat instead of a page whose requests fail,
 *  and draws the projects pages in the workspace's page chrome in either presentation. */
function ProjectsGate({ children }: { children: ReactNode }) {
  const localize = useLocalize();
  const { loaded, canUse } = useProjectsAccess();
  if (!loaded) {
    return null;
  }
  if (!canUse) {
    return <Navigate to="/c/new" replace={true} />;
  }
  return (
    <WorkspaceShell section="projects" title={localize('com_ui_projects')}>
      {children}
    </WorkspaceShell>
  );
}

export function ProjectsRoute() {
  return (
    <ProjectsGate>
      <ProjectsView />
    </ProjectsGate>
  );
}

export function ProjectWorkspaceRoute() {
  return (
    <ProjectsGate>
      <ProjectWorkspace />
    </ProjectsGate>
  );
}
