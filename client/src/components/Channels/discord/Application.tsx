import { useEffect, useId, useRef } from 'react';
import { useForm } from 'react-hook-form';
import { useMutation } from '@tanstack/react-query';
import { dataService, MutationKeys } from 'librechat-data-provider';
import { Alert, Input, Label, InfoHoverCard, SecretInput, labelVariants } from '@librechat/client';
import type {
  ConfigureDiscordApplication,
  DiscordApplicationSummary,
} from 'librechat-data-provider';
import type { ReactNode } from 'react';
import SharedLinkCopyButton from '~/components/Conversations/ConvoOptions/SharedLinkCopyButton';
import { failureCode, failureMessage } from './failure';
import { useLocalize } from '~/hooks';

type Fields = { applicationId: string; name: string; botToken: string; clientSecret: string };

/** The form only: the dialog renders its Cancel and Save, which submit it through `id`. */
export default function Application({
  id: formId,
  app,
  verified,
  callback,
  principal,
  onReady,
  onSaved,
  onConflict,
}: {
  id: string;
  app?: DiscordApplicationSummary;
  verified: boolean;
  /** The OAuth redirect URL field, which leads the Add form. */
  callback?: ReactNode;
  principal: string;
  /** Whether something changed and nothing required is missing, so the dialog's Save waits. */
  onReady: (ready: boolean) => void;
  onSaved: () => Promise<void>;
  onConflict: () => Promise<void>;
}) {
  const localize = useLocalize();
  const id = useId();
  const input = useRef<ConfigureDiscordApplication>();
  const {
    register,
    handleSubmit,
    setFocus,
    watch,
    formState: { isDirty },
  } = useForm<Fields>({
    defaultValues: {
      applicationId: app?.applicationId ?? '',
      name: app?.name ?? '',
      botToken: '',
      clientSecret: '',
    },
  });
  /** The field the dialog focuses first: the ID to add, else the rejected token, else the name. */
  let initial: keyof Fields = 'name';
  if (!app) initial = 'applicationId';
  else if (app.healthStatus === 'token_invalid') initial = 'botToken';
  useEffect(() => {
    if (verified) setFocus(initial);
  }, [initial, setFocus, verified]);
  const missing =
    !app && watch(['applicationId', 'botToken', 'clientSecret']).some((v) => !v.trim());
  const ready = isDirty && !missing;
  useEffect(() => onReady(ready), [ready, onReady]);
  const save = useMutation({
    mutationKey: [MutationKeys.discordConfigure, principal],
    mutationFn: async () => {
      const value = input.current;
      input.current = undefined;
      if (!value) throw new Error('Missing application');
      try {
        await dataService.configureDiscordApplication(value);
      } catch (error) {
        const code = failureCode(error);
        if (code === 'changed' || code === 'application_changed') await onConflict();
        throw new Error(code ?? 'configuration_failed');
      }
    },
    onSuccess: onSaved,
  });
  if (!verified) return null;
  const failed = save.error instanceof Error ? save.error.message : undefined;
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
      {callback}
      {app ? (
        // The ID names the app being updated, so it is a read-only value to copy, not a field.
        <div className="flex flex-col gap-1.5">
          <p id={id + '-app'} className={labelVariants({ variant: 'section' })}>
            {localize('com_ui_discord_app_id')}
          </p>
          <SharedLinkCopyButton
            sharedLink={app.applicationId}
            labelledBy={id + '-app'}
            align="start"
            copyLabel={localize('com_ui_discord_copy_app_id')}
            copiedMessage={localize('com_ui_copied')}
          />
        </div>
      ) : (
        <div className="flex flex-col gap-1.5">
          <Label variant="field" htmlFor={id + '-app'}>
            {localize('com_ui_discord_app_id')}
          </Label>
          <Input
            id={id + '-app'}
            {...register('applicationId')}
            data-autofocus
            required
            inputMode="numeric"
            pattern="[0-9]{1,20}"
          />
        </div>
      )}
      <div className="flex flex-col gap-1.5">
        <Label variant="field" htmlFor={id + '-name'}>
          {localize('com_ui_name')}{' '}
          <span className="text-text-secondary font-normal">{localize('com_ui_optional')}</span>
        </Label>
        <Input
          id={id + '-name'}
          {...register('name')}
          data-autofocus={initial === 'name' || undefined}
          maxLength={100}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center gap-1.5">
          <Label variant="field" htmlFor={id + '-token'} className="w-fit">
            {localize('com_ui_discord_bot_token')}
          </Label>
          {app && <InfoHoverCard icon="info" text={localize('com_ui_discord_rotate_help')} />}
        </div>
        <SecretInput
          id={id + '-token'}
          {...register('botToken')}
          data-autofocus={initial === 'botToken' || undefined}
          // A stored app always holds both credentials (the API refuses to save one without them).
          saved={app != null}
          savedLabel={localize('com_ui_discord_credential_saved')}
          autoComplete="new-password"
          maxLength={512}
          required={!app}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center gap-1.5">
          <Label variant="field" htmlFor={id + '-secret'} className="w-fit">
            {localize('com_ui_slack_apps_client_secret')}
          </Label>
          {app && <InfoHoverCard icon="info" text={localize('com_ui_discord_rotate_help')} />}
        </div>
        <SecretInput
          id={id + '-secret'}
          {...register('clientSecret')}
          saved={app != null}
          savedLabel={localize('com_ui_discord_credential_saved')}
          autoComplete="new-password"
          maxLength={512}
          required={!app}
        />
      </div>
      {save.isError && (
        <Alert variant="error">
          {localize(
            failed === 'unsupported_installation'
              ? 'com_ui_discord_code_grant_required'
              : failureMessage(failed, 'com_ui_discord_save_error'),
          )}
        </Alert>
      )}
    </form>
  );
}
