import { Share2 } from 'lucide-react';
import { Button } from '@librechat/client';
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
 *
 * In a row it is an icon that waits for the row to be hovered or focused. A dialog footer has no
 * row to reveal it, so there `footer` draws it as a labelled button like the ones beside it.
 */
export default function Share({
  access,
  name,
  canManage,
  footer = false,
  compact = false,
}: {
  access?: ConnectionAccess;
  name: string;
  canManage: boolean;
  footer?: boolean;
  compact?: boolean;
}) {
  const localize = useLocalize();
  const queryClient = useQueryClient();
  if (access == null || (!canManage && (access.permissions & PermissionBits.SHARE) === 0)) {
    return null;
  }
  const label = localize('com_ui_events_connection_share', { 0: name });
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
      {footer ? (
        <Button
          type="button"
          variant="outline"
          size={compact ? 'sm' : 'default'}
          aria-label={label}
        >
          <Share2 className="size-4" aria-hidden={true} />
          {localize('com_ui_share')}
        </Button>
      ) : (
        <button type="button" aria-label={label} className={rowActionClasses({ open: false })}>
          <Share2 className="size-4" aria-hidden={true} />
        </button>
      )}
    </GenericGrantAccessDialog>
  );
}
