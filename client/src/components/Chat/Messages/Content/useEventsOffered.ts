import { Permissions, PermissionTypes } from 'librechat-data-provider';
import { useGetStartupConfig } from '~/data-provider';
import { useHasAccess } from '~/hooks';

/** Whether this deployment has agent events and the reader may use them. */
export default function useEventsOffered(): boolean {
  const { data: startupConfig } = useGetStartupConfig();
  const allowed = useHasAccess({
    permissionType: PermissionTypes.AGENT_EVENTS,
    permission: Permissions.USE,
  });
  return (
    startupConfig?.agentEventsEnabled === true &&
    startupConfig.automationsUnavailable !== 'clustered' &&
    allowed
  );
}
