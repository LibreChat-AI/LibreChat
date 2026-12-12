import axios from 'axios';
import { Alert, Button } from '@librechat/client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { dataService, MutationKeys, QueryKeys } from 'librechat-data-provider';
import type { DiscordApplicationSummary } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { Tone } from './Icon';
import { useLocalize } from '~/hooks';
import Refresh from './Refresh';
import { Dot } from './Icon';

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
  let line = localize('com_ui_discord_app_unchecked');
  let tone: Tone = 'neutral';
  if (rejected) line = localize('com_ui_discord_commands_after_token');
  else if (status.isLoading) line = localize('com_ui_loading');
  else if (!status.isError && result) {
    tone = result.state === 'registered' ? 'success' : 'warning';
    line =
      result.state === 'conflict'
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
          );
  }
  const failed = status.isError || register.isError;
  const needed =
    status.isSuccess &&
    !register.isError &&
    (result?.state === 'pending' || result?.state === 'missing');
  let action: ReactNode = null;
  if (needed)
    action = (
      <Button
        type="button"
        size="sm"
        variant="submit"
        className="shrink-0"
        disabled={register.isLoading || status.isFetching}
        onClick={() => register.mutate()}
      >
        {localize(
          result.state === 'missing'
            ? 'com_ui_discord_restore_commands'
            : 'com_ui_discord_register',
        )}
      </Button>
    );
  else if (!rejected)
    action = (
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="shrink-0"
        disabled={status.isFetching || register.isLoading}
        aria-busy={status.isFetching}
        onClick={() => {
          register.reset();
          void status.refetch();
        }}
      >
        <Refresh spinning={status.isFetching} />
        {localize(failed ? 'com_ui_retry' : 'com_ui_refresh')}
      </Button>
    );
  return (
    <section
      id={'discord-commands-' + app.applicationId}
      className="flex flex-col gap-2"
      aria-labelledby={'discord-commands-heading-' + app.applicationId}
    >
      <div className="flex items-center gap-3">
        {/* The state lives in the dot's tooltip, as on the bot rows; the live region announces it. */}
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <h3
            id={'discord-commands-heading-' + app.applicationId}
            className="text-text-primary text-sm font-medium"
          >
            {localize('com_ui_discord_commands')}
          </h3>
          <Dot tone={tone} label={line} />
          <span role="status" className="sr-only">
            {line}
          </span>
        </div>
        {action}
      </div>
      {failed && <Alert variant="error">{localize('com_ui_discord_commands_error')}</Alert>}
    </section>
  );
}
