import type { ClientSession } from 'mongoose';
import { createSlackWorkspaceModel } from '~/models/slackWorkspace';

interface WorkspaceScope {
  workspaceId: string;
  tenantId?: string;
  teamId?: string;
  appId?: string;
}

const activeWorkspace = (scope: WorkspaceScope) => ({
  workspaceId: scope.workspaceId,
  tenantId: !scope.tenantId || scope.tenantId === '_' ? null : scope.tenantId,
  status: 'active' as const,
  ...(scope.teamId === undefined ? {} : { teamId: scope.teamId }),
  ...(scope.appId === undefined ? {} : { appId: scope.appId }),
});

export async function isSlackWorkspaceActive(
  mongoose: typeof import('mongoose'),
  scope: WorkspaceScope,
): Promise<boolean> {
  const active = await createSlackWorkspaceModel(mongoose)
    .exists(activeWorkspace(scope))
    .read('primary');
  return active != null;
}

/** Join an admission/configuration write to the installation's disconnect fence. */
export async function touchSlackWorkspace(
  mongoose: typeof import('mongoose'),
  scope: WorkspaceScope,
  session: ClientSession,
): Promise<boolean> {
  const current = await createSlackWorkspaceModel(mongoose).updateOne(
    activeWorkspace(scope),
    { $inc: { authorityWrites: 1 } },
    { session },
  );
  return current.matchedCount === 1;
}
