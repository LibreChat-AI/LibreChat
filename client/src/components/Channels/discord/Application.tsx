import { useEffect, useId, useRef } from 'react';
import axios from 'axios';
import { useForm } from 'react-hook-form';
import { useMutation } from '@tanstack/react-query';
import { Alert, Button, Input, Label } from '@librechat/client';
import { dataService, MutationKeys } from 'librechat-data-provider';
import type {
  ConfigureDiscordApplication,
  DiscordApplicationSummary,
} from 'librechat-data-provider';
import { useLocalize } from '~/hooks';

type Fields = { applicationId: string; name: string; botToken: string; clientSecret: string };

export default function Application({
  app,
  principal,
  onSaved,
  onCancel,
  onConflict,
}: {
  app?: DiscordApplicationSummary;
  principal: string;
  onSaved: () => Promise<void>;
  onCancel: () => void;
  onConflict: () => Promise<void>;
}) {
  const localize = useLocalize();
  const id = useId();
  const input = useRef<ConfigureDiscordApplication>();
  const { register, handleSubmit, setFocus } = useForm<Fields>({
    defaultValues: {
      applicationId: app?.applicationId ?? '',
      name: app?.name ?? '',
      botToken: '',
      clientSecret: '',
    },
  });
  useEffect(() => {
    if (!app) setFocus('applicationId');
    else setFocus(app.healthStatus === 'token_invalid' ? 'botToken' : 'name');
  }, [app, setFocus]);
  const save = useMutation({
    mutationKey: [MutationKeys.discordConfigure, principal],
    mutationFn: async () => {
      const value = input.current;
      input.current = undefined;
      if (!value) throw new Error('Missing application');
      try {
        await dataService.configureDiscordApplication(value);
      } catch (error) {
        const code = axios.isAxiosError<{ error?: { code?: string } }>(error)
          ? error.response?.data?.error?.code
          : undefined;
        if (code === 'changed' || code === 'application_changed') await onConflict();
        throw new Error(code === 'unsupported_installation' ? code : 'configuration_failed');
      }
    },
    onSuccess: onSaved,
  });
  return (
    <form
      className="space-y-3"
      onSubmit={handleSubmit(async (values) => {
        input.current = {
          applicationId: values.applicationId,
          name: values.name.trim() || undefined,
          expectedRevision: app?.revision,
          botToken: values.botToken.trim() || undefined,
          clientSecret: values.clientSecret.trim() || undefined,
        };
        await save.mutateAsync().catch(() => undefined);
      })}
    >
      <h4 className="font-medium">
        {localize(app ? 'com_ui_discord_rotate' : 'com_ui_discord_add_app')}
      </h4>
      <p className="text-text-secondary text-sm">
        {localize(app ? 'com_ui_discord_rotate_help' : 'com_ui_discord_dedicated')}
      </p>
      <Label htmlFor={id + '-app'}>{localize('com_ui_discord_app_id')}</Label>
      <Input
        id={id + '-app'}
        {...register('applicationId')}
        readOnly={!!app}
        required
        inputMode="numeric"
        pattern="[0-9]{1,20}"
      />
      <Label htmlFor={id + '-name'}>{localize('com_ui_name')}</Label>
      <Input id={id + '-name'} {...register('name')} maxLength={100} />
      <Label htmlFor={id + '-token'}>{localize('com_ui_discord_bot_token')}</Label>
      <Input
        id={id + '-token'}
        {...register('botToken')}
        type="password"
        autoComplete="new-password"
        maxLength={512}
        required={!app}
      />
      <Label htmlFor={id + '-secret'}>{localize('com_ui_slack_apps_client_secret')}</Label>
      <Input
        id={id + '-secret'}
        {...register('clientSecret')}
        type="password"
        autoComplete="new-password"
        maxLength={512}
        required={!app}
      />
      {save.isError && (
        <Alert variant="error">
          {localize(
            save.error instanceof Error && save.error.message === 'unsupported_installation'
              ? 'com_ui_discord_code_grant_required'
              : 'com_ui_discord_save_error',
          )}
        </Alert>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="submit" disabled={save.isLoading}>
          {localize('com_ui_save')}
        </Button>
        <Button type="button" variant="outline" disabled={save.isLoading} onClick={onCancel}>
          {localize('com_ui_cancel')}
        </Button>
      </div>
    </form>
  );
}
