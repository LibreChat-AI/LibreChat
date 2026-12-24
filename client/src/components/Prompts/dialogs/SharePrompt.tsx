import React from 'react';
import { SystemRoles, ResourceType, PermissionBits } from 'librechat-data-provider';
import type { TPromptGroup } from 'librechat-data-provider';
import { useAuthContext, useShareScopes, useResourcePermissions } from '~/hooks';
import { GenericGrantAccessDialog } from '~/components/Sharing';

const SharePrompt = React.memo(
  ({
    group,
    disabled,
    compact = false,
  }: {
    group?: TPromptGroup;
    disabled: boolean;
    /** Draws the trigger as one of a page bar's quiet actions, with its share count. */
    compact?: boolean;
  }) => {
    const { user } = useAuthContext();

    // Check if user has permission to share prompts
    const hasAccessToSharePrompts = useShareScopes(ResourceType.PROMPTGROUP).canShare;

    // Check user's permissions on this specific promptGroup
    // The query will be disabled if groupId is empty
    const groupId = group?._id || '';
    const { hasPermission, isLoading: permissionsLoading } = useResourcePermissions(
      ResourceType.PROMPTGROUP,
      groupId,
    );

    // Early return if no group
    if (!group || !groupId) {
      return null;
    }

    const canShareThisPrompt = hasPermission(PermissionBits.SHARE);

    const shouldShowShareButton =
      (group.author === user?.id || user?.role === SystemRoles.ADMIN || canShareThisPrompt) &&
      hasAccessToSharePrompts &&
      !permissionsLoading;

    if (!shouldShowShareButton) {
      return null;
    }

    return (
      <GenericGrantAccessDialog
        resourceDbId={groupId}
        resourceName={group.name}
        resourceType={ResourceType.PROMPTGROUP}
        disabled={disabled}
        compact={compact}
      />
    );
  },
);

SharePrompt.displayName = 'SharePrompt';

export default SharePrompt;
