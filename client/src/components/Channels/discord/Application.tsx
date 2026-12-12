import { useEffect, useId, useRef } from 'react';
import axios from 'axios';
import { useForm } from 'react-hook-form';
import { useMutation } from '@tanstack/react-query';
import { dataService, MutationKeys } from 'librechat-data-provider';
import { Alert, Input, Label, SecretInput } from '@librechat/client';
import type {
  ConfigureDiscordApplication,
  DiscordApplicationSummary,
} from 'librechat-data-provider';
import { useLocalize } from '~/hooks';

type Fields = { applicationId: string; name: string; botToken: string; clientSecret: string };

/** The form only: the dialog renders its Cancel and Save, which submit it through `id`. */
export default function Application({
  id: formId,
  app,
  verified,
  principal,
  onSaved,
  onConflict,
}: {
  id: string;
  app?: DiscordApplicationSummary;
  verified: boolean;
  principal: string;
  onSaved: () => Promise<void>;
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
    if (!verified) return;
    if (!app) setFocus('applicationId');
    else setFocus(app.healthStatus === 'token_invalid' ? 'botToken' : 'name');
  }, [app, setFocus, verified]);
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
  if (!verified) return null;
  return (
    <form
      id={formId}
      className="flex flex-col gap-4"
      onSubmit={handleSubmit(async (values) => {
        input.current = {
          applicationId: app?.applicationId ?? values.applicationId,
          name: values.name.trim() || undefined,
          expectedRevision: app?.revision,
          botToken: values.botToken.trim() || undefined,
          clientSecret: values.clientSecret.trim() || undefined,
        };
        await save.mutateAsync().catch(() => undefined);
      })}
    >
      {app && (
        <p className="text-text-secondary text-sm">{localize('com_ui_discord_rotate_help')}</p>
      )}
      {app ? (
        // The ID names the app being updated, so it reads as fixed text, not a field.
        <div className="flex flex-col gap-1.5">
          <p className="text-text-secondary text-sm font-medium">
            {localize('com_ui_discord_app_id')}
          </p>
          <p className="text-text-primary font-mono text-sm [overflow-wrap:anywhere]">
            {app.applicationId}
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={id + '-app'}>{localize('com_ui_discord_app_id')}</Label>
          <Input
            id={id + '-app'}
            {...register('applicationId')}
            required
            inputMode="numeric"
            pattern="[0-9]{1,20}"
          />
        </div>
      )}
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={id + '-name'}>
          {localize('com_ui_name')}{' '}
          <span className="text-text-secondary font-normal">{localize('com_ui_optional')}</span>
        </Label>
        <Input id={id + '-name'} {...register('name')} maxLength={100} />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={id + '-token'}>{localize('com_ui_discord_bot_token')}</Label>
        <SecretInput
          id={id + '-token'}
          {...register('botToken')}
          autoComplete="new-password"
          maxLength={512}
          required={!app}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={id + '-secret'}>{localize('com_ui_slack_apps_client_secret')}</Label>
        <SecretInput
          id={id + '-secret'}
          {...register('clientSecret')}
          autoComplete="new-password"
          maxLength={512}
          required={!app}
        />
      </div>
      {save.isError && (
        <Alert variant="error">
          {localize(
            save.error instanceof Error && save.error.message === 'unsupported_installation'
              ? 'com_ui_discord_code_grant_required'
              : 'com_ui_discord_save_error',
          )}
        </Alert>
      )}
    </form>
  );
}
