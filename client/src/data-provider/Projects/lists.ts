import { PermissionBits } from 'librechat-data-provider';
import type { ProjectListResponse, TChatProject } from 'librechat-data-provider';
import type { InfiniteData } from '@tanstack/react-query';

/** A project somebody else owns and shares with the signed-in person. */
export const isSharedProject = (project: Pick<TChatProject, 'owner'>): boolean =>
  project.owner != null;

/** The loaded projects, each once: the person's own in the list's order, then the shared ones. */
export function listedProjects(data?: InfiniteData<ProjectListResponse>): TChatProject[] {
  const projects = new Map<string, TChatProject>();
  for (const page of data?.pages ?? []) {
    for (const project of page.projects ?? []) {
      if (!projects.has(project._id)) {
        projects.set(project._id, project);
      }
    }
  }
  for (const project of data?.pages[0]?.shared ?? []) {
    if (!projects.has(project._id)) {
      projects.set(project._id, project);
    }
  }
  return [...projects.values()];
}

/** What the signed-in person may do with a project they opened. */
export function projectRights({
  permissions,
  owner,
}: Pick<TChatProject, 'permissions' | 'owner'>): {
  canEdit: boolean;
  canShare: boolean;
  canDelete: boolean;
} {
  /** Lists, and servers from before sharing, leave the permissions out of one's own projects. */
  const own = permissions == null && owner == null;
  const has = (bit: PermissionBits) => own || ((permissions ?? 0) & bit) === bit;
  return {
    canEdit: has(PermissionBits.EDIT),
    canShare: !own && has(PermissionBits.SHARE),
    canDelete: has(PermissionBits.DELETE),
  };
}
