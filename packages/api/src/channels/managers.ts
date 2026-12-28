import {
  AccessRoleIds,
  PermissionBits,
  PrincipalType,
  ResourceType,
} from 'librechat-data-provider';
import type { SlackWorkspaceStorage } from '@librechat/data-schemas';
import type { PermissionChange } from '~/acl/types';
import type { ServerRequest } from '~/types/http';
import { runAuditedPermissionUpdate } from '~/acl/audit';

type BotManagerWriteResult = Awaited<ReturnType<SlackWorkspaceStorage['setBotManagers']>>;

export type SlackManagerAudit = Parameters<typeof runAuditedPermissionUpdate>[0]['deps'];

/** Individual managers stay on the workspace list, but share the ACL audit policy. */
export async function auditSlackManagers({
  req,
  resourceId,
  previous,
  userIds,
  audit,
  save,
}: {
  req: ServerRequest;
  resourceId: string;
  previous: readonly string[];
  userIds: readonly string[];
  audit: SlackManagerAudit;
  save: () => Promise<BotManagerWriteResult>;
}): Promise<BotManagerWriteResult> {
  const before = new Set(previous.map((id) => id.toLowerCase()));
  const after = new Set(userIds.map((id) => id.toLowerCase()));
  const snapshot = {
    roleId: AccessRoleIds.SLACK_BOT_MANAGER,
    permBits: PermissionBits.VIEW | PermissionBits.EDIT,
  };
  const changes: PermissionChange[] = [
    ...[...after]
      .filter((id) => !before.has(id))
      .map(
        (id): PermissionChange => ({
          action: 'assigned',
          principal: { type: PrincipalType.USER, id },
          previous: null,
          written: snapshot,
        }),
      ),
    ...[...before]
      .filter((id) => !after.has(id))
      .map(
        (id): PermissionChange => ({
          action: 'removed',
          principal: { type: PrincipalType.USER, id },
          previous: snapshot,
          written: null,
        }),
      ),
  ];
  const refused = new Error('Slack bot manager save refused');
  let result: BotManagerWriteResult | undefined;
  try {
    return await runAuditedPermissionUpdate({
      req,
      resourceId,
      resourceType: ResourceType.SLACK_BOT,
      deps: audit,
      update: async (beforeWrite, afterWrite) => {
        await beforeWrite({ aclChanges: changes, insightsChanges: [] });
        result = await save();
        if (!result.ok) throw refused;
        await afterWrite();
        return result;
      },
    });
  } catch (error) {
    if (error === refused && result) return result;
    throw error;
  }
}
