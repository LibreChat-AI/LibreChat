import { MessageSquare } from 'lucide-react';
import { Button, Spinner } from '@librechat/client';
import { useMutation } from '@tanstack/react-query';
import { MutationKeys, dataService } from 'librechat-data-provider';
import { channelErrorLabel } from '~/utils/channelErrors';
import { useLocalize } from '~/hooks';
import useNotify from '../useNotify';

/** Sends the person a direct message from the bot, to see that it answers. */
export default function Test({
  workspaceId,
  principalKey,
}: {
  workspaceId: string;
  principalKey: string;
}) {
  const localize = useLocalize();
  const notify = useNotify();
  const test = useMutation({
    mutationKey: [MutationKeys.slackWorkspaceTest, principalKey, workspaceId],
    mutationFn: () => dataService.sendSlackWorkspaceTest(workspaceId),
    onSuccess: () => notify.success('com_ui_slack_test_sent'),
    onError: (error) => notify.error(channelErrorLabel(error, 'com_ui_slack_test_error')),
  });

  return (
    <Button
      type="button"
      variant="ghost"
      size="compact"
      className="-ms-2.5"
      disabled={test.isLoading}
      aria-busy={test.isLoading}
      onClick={() => test.mutate()}
    >
      {test.isLoading ? (
        <Spinner className="size-4" aria-hidden="true" />
      ) : (
        <MessageSquare className="size-4" aria-hidden="true" />
      )}
      {localize('com_ui_slack_test_dm')}
    </Button>
  );
}
