import {
  Permissions,
  PermissionTypes,
  isEphemeralAgentId,
  specOverridesUserToggle,
} from 'librechat-data-provider';
import { useGetStartupConfig } from '~/data-provider';
import useHasAccess from '~/hooks/Roles/useHasAccess';
import { getModelSpec } from '~/utils/endpoints';

/** Whether the role may search files and the chat's model spec does not keep it off for good. */
export default function useFileSearchAccess(
  agentId?: string | null,
  specName?: string | null,
): boolean {
  const permitted = useHasAccess({
    permissionType: PermissionTypes.FILE_SEARCH,
    permission: Permissions.USE,
  });
  const { data: startupConfig } = useGetStartupConfig();
  const modelSpec = isEphemeralAgentId(agentId)
    ? getModelSpec({ specName, startupConfig })
    : undefined;
  return (
    permitted &&
    !(modelSpec?.fileSearch === false && specOverridesUserToggle(modelSpec, 'file_search'))
  );
}
