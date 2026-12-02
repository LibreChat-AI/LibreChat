import axios from 'axios';
import { Alert, Button } from '@librechat/client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { dataService, MutationKeys, QueryKeys } from 'librechat-data-provider';
import type { DiscordApplicationSummary } from 'librechat-data-provider';
import { useLocalize } from '~/hooks';

export default function Commands({
  app,
  principal,
}: {
  app: DiscordApplicationSummary;
  principal: string;
}) {
  const localize = useLocalize();
  const client = useQueryClient();
  const key = [QueryKeys.discordCommands, principal, app.applicationId, app.revision];
  const status = useQuery(
    key,
    () => dataService.getDiscordCommands(app.applicationId, app.revision),
    { retry: false, cacheTime: 0 },
  );
  const register = useMutation({
    mutationKey: [MutationKeys.discordRegister, principal, app.applicationId],
    mutationFn: () => dataService.registerDiscordCommands(app.applicationId, app.revision),
    onError: async (error) => {
      if (axios.isAxiosError(error) && error.response?.status === 409)
        await client.invalidateQueries([QueryKeys.discordApplications, principal]);
    },
    onSuccess: async () => {
      await client.invalidateQueries(key);
    },
  });
  const result = status.data;
  return (
    <section
      id={'discord-commands-' + app.applicationId}
      className="space-y-2"
      aria-label={localize('com_ui_discord_commands')}
    >
      {status.isLoading && <p role="status">{localize('com_ui_loading')}</p>}
      {(status.isError || register.isError) && (
        <Alert variant="error">{localize('com_ui_discord_commands_error')}</Alert>
      )}
      {!status.isError && result && (
        <p role="status">
          {result.state === 'conflict'
            ? localize(
                result.action === 'delete_replacement_and_register'
                  ? 'com_ui_discord_command_replaced'
                  : 'com_ui_discord_command_conflict',
                { 0: '/' + result.command },
              )
            : localize(
                (
                  {
                    registered: 'com_ui_discord_commands_registered',
                    missing: 'com_ui_discord_commands_missing',
                    pending: 'com_ui_discord_commands_pending',
                  } as const
                )[result.state],
              )}
        </p>
      )}
      <Button
        type="button"
        variant="outline"
        disabled={register.isLoading || status.isFetching}
        onClick={() => register.mutate()}
      >
        {localize('com_ui_discord_register')}
      </Button>
    </section>
  );
}
