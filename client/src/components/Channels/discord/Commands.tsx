import axios from 'axios';
import { Button, ErrorCard, labelVariants } from '@librechat/client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { dataService, MutationKeys, QueryKeys } from 'librechat-data-provider';
import type { DiscordApplicationSummary } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import Refresh, { useRefresh } from './Refresh';
import { readFailureMessage } from './failure';
import { failedRead } from '~/utils/reload';
import { useLocalize } from '~/hooks';
import useNotify from '../useNotify';
import Reveal from './Reveal';

export default function Commands({
  app,
  principal,
}: {
  app: DiscordApplicationSummary;
  principal: string;
}) {
  const localize = useLocalize();
  const client = useQueryClient();
  const notify = useNotify();
  const key = [QueryKeys.discordCommands, principal, app.applicationId, app.revision] as const;
  const scope = `${app.applicationId}:${app.revision}`;
  /** Discord answers nothing for a rejected token, so the check waits for new credentials. */
  const rejected = app.healthStatus === 'token_invalid';
  const status = useQuery(
    key,
    () => dataService.getDiscordCommands(app.applicationId, app.revision),
    { retry: false, cacheTime: 0, enabled: !rejected },
  );
  const check = useRefresh(status, scope, { quiet: true });
  const statusFailure = useQueryFailure(status, scope, key);
  const register = useMutation({
    mutationKey: [MutationKeys.discordRegister, principal, app.applicationId],
    mutationFn: () => dataService.registerDiscordCommands(app.applicationId, app.revision),
    onError: async (error) => {
      notify.error('com_ui_discord_register_error');
      if (axios.isAxiosError(error) && error.response?.status === 409)
        await client.invalidateQueries([QueryKeys.discordApplications, principal]);
    },
    onSuccess: async () => {
      await client.invalidateQueries(key);
      notify.success('com_ui_discord_commands_registered');
    },
  });
  const result = status.data;
  let line = localize('com_ui_discord_app_unchecked');
  if (rejected) line = localize('com_ui_discord_commands_after_token');
  else if (status.isLoading) line = localize('com_ui_loading');
  else if (!failedRead(status) && result) {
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
  const needed =
    !failedRead(status) && (result?.state === 'pending' || result?.state === 'missing');
  let action: ReactNode = null;
  if (needed)
    action = (
      <Button
        type="button"
        size="sm"
        variant={result.state === 'missing' ? 'outline' : 'submit'}
        className="shrink-0"
        disabled={register.isLoading}
        onClick={() => register.mutate()}
      >
        {localize(
          result.state === 'missing'
            ? 'com_ui_discord_restore_commands'
            : 'com_ui_discord_register',
        )}
      </Button>
    );
  else if (!rejected && !statusFailure)
    action = (
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="shrink-0"
        disabled={check.busy || register.isLoading}
        aria-busy={check.busy}
        onClick={check.run}
      >
        <Refresh spinning={check.busy} />
        {localize('com_ui_refresh')}
      </Button>
    );
  return (
    <section
      id={'discord-commands-' + app.applicationId}
      className="flex flex-col gap-2"
      aria-labelledby={'discord-commands-heading-' + app.applicationId}
    >
      <div className="flex items-center gap-3">
        {/* The state shows on the bot's dot in the list; here it is only announced after a check. */}
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <h3
            id={'discord-commands-heading-' + app.applicationId}
            className={labelVariants({ variant: 'section' })}
          >
            {localize('com_ui_discord_commands')}
          </h3>
          <span role="status" className="sr-only">
            {line}
          </span>
        </div>
        {action}
      </div>
      <Reveal open={statusFailure != null} gap={2}>
        <ErrorCard
          message={localize(
            readFailureMessage(
              statusFailure?.error,
              'com_ui_discord_commands_error',
              'com_ui_discord_token_invalid',
            ),
          )}
          manualRetryFailed={statusFailure?.manualRetryFailed}
          action={retryAction(
            statusFailure,
            localize('com_ui_retry'),
            register.isLoading ? { disabled: true } : undefined,
          )}
        />
      </Reveal>
    </section>
  );
}
