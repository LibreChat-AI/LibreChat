import { Share2 } from 'lucide-react';
import { Button } from '@librechat/client';
import { useQueryClient } from '@tanstack/react-query';
import { QueryKeys, ResourceType } from 'librechat-data-provider';
import type { SlackWorkspace } from 'librechat-data-provider';
import GenericGrantAccessDialog from '~/components/Sharing/GenericGrantAccessDialog';
import { useLocalize } from '~/hooks';

/** Who can manage this workspace's bot, in the app's share dialog. */
export default function Share({
  workspace,
  principalKey,
  disabled,
}: {
  workspace: SlackWorkspace;
  principalKey: string;
  disabled: boolean;
}) {
  const localize = useLocalize();
  const client = useQueryClient();
  const { workspaceId, teamName } = workspace;

  return (
    <GenericGrantAccessDialog
      resourceType={ResourceType.SLACK_BOT}
      resourceDbId={workspaceId}
      resourceName={teamName}
      canSharePublic
      buttonClassName="max-sm:w-full"
      alone={localize('com_ui_slack_bot_only_admins')}
      /* The shares move the workspace's revision, which Disconnect confirms. */
      onSaveSettled={() => void client.invalidateQueries([QueryKeys.slackWorkspaces, principalKey])}
    >
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-9 max-sm:w-full"
        disabled={disabled}
        aria-label={localize('com_ui_share_var', { 0: teamName })}
        /* The dialog keeps what it read; another tab may have changed it since. */
        onClick={() =>
          void client.invalidateQueries([
            QueryKeys.resourcePermissions,
            ResourceType.SLACK_BOT,
            workspaceId,
          ])
        }
      >
        <Share2 className="size-4 shrink-0" aria-hidden="true" />
        {localize('com_ui_share')}
      </Button>
    </GenericGrantAccessDialog>
  );
}
