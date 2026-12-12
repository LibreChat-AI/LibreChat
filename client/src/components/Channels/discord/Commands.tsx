import axios from 'axios';
import { Alert, Button } from '@librechat/client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { dataService, MutationKeys, QueryKeys } from 'librechat-data-provider';
import type { DiscordApplicationSummary } from 'librechat-data-provider';
import { useLocalize } from '~/hooks';
import Loading from '../Loading';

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
  /** Discord answers nothing for a rejected token, so the check waits for new credentials. */
  const rejected = app.healthStatus === 'token_invalid';
  const status = useQuery(
    key,
    () => dataService.getDiscordCommands(app.applicationId, app.revision),
    { retry: false, cacheTime: 0, enabled: !rejected },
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
  if (rejected)
    return (
      <p className="text-text-secondary text-sm text-pretty">
        {localize('com_ui_discord_commands_after_token')}
      </p>
    );
  return (
    <section
      id={'discord-commands-' + app.applicationId}
      className="flex flex-col items-start gap-2"
      aria-label={localize('com_ui_discord_commands')}
    >
      {status.isLoading && <Loading />}
      {(status.isError || register.isError) && (
        <Alert variant="error">{localize('com_ui_discord_commands_error')}</Alert>
      )}
      {!status.isError && result && (
        <p role="status" className="text-text-secondary text-sm text-pretty">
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
      {status.isSuccess &&
      !register.isError &&
      (result?.state === 'pending' || result?.state === 'missing') ? (
        <Button
          type="button"
          size="sm"
          variant="submit"
          disabled={register.isLoading || status.isFetching}
          onClick={() => register.mutate()}
        >
          {localize(
            result.state === 'missing'
              ? 'com_ui_discord_restore_commands'
              : 'com_ui_discord_register',
          )}
        </Button>
      ) : (
        !status.isLoading && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={status.isFetching || register.isLoading}
            onClick={() => {
              register.reset();
              void status.refetch();
            }}
          >
            {localize(
              status.isError || register.isError ? 'com_ui_retry' : 'com_ui_discord_check_commands',
            )}
          </Button>
        )
      )}
    </section>
  );
}
