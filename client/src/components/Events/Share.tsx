import { Share2 } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { QueryKeys, PermissionBits, ResourceType } from 'librechat-data-provider';
import type { ConnectionAccess } from 'librechat-data-provider';
import { GenericGrantAccessDialog } from '~/components/Sharing';
import { rowActionClasses } from '~/utils';
import { useLocalize } from '~/hooks';

/** A connection's owner, by name, under its own name in a row. Nothing when none is named. */
export function Owner({ access }: { access?: ConnectionAccess }) {
  const localize = useLocalize();
  const name = access?.owner?.name;
  if (name == null) {
    return null;
  }
  return (
    <span className="text-text-secondary truncate text-xs">
      {localize('com_ui_events_connection_owner', { 0: name })}
    </span>
  );
}

/**
 * Opens the app's share dialog for a connection or webhook source, for whoever may share it:
 * its owner, or anyone who manages events, who alone may share it with everyone. Nothing for
 * someone who may only use it, or from a server that says nothing of access.
 */
export default function Share({
  access,
  name,
  canManage,
}: {
  access?: ConnectionAccess;
  name: string;
  canManage: boolean;
}) {
  const localize = useLocalize();
  const queryClient = useQueryClient();
  if (access == null || (!canManage && (access.permissions & PermissionBits.SHARE) === 0)) {
    return null;
  }
  return (
    <GenericGrantAccessDialog
      resourceDbId={access.resourceId}
      resourceName={name}
      resourceType={ResourceType.EVENT_CONNECTION}
      canSharePublic={canManage}
      onGrantAccess={() => {
        // A share changes who owns it and who may use it: every list of connections shows that.
        for (const key of [
          QueryKeys.agentEventSetupConnections,
          QueryKeys.agentEventSources,
          QueryKeys.agentEventConnections,
        ])
          void queryClient.invalidateQueries([key]);
      }}
    >
      <button
        type="button"
        aria-label={localize('com_ui_events_connection_share', { 0: name })}
        className={rowActionClasses({ open: false })}
      >
        <Share2 className="size-4" aria-hidden={true} />
      </button>
    </GenericGrantAccessDialog>
  );
}
