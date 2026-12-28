import { useEffect, useId, useRef, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Input, Label, Button, Spinner, SecretInput } from '@librechat/client';
import {
  QueryKeys,
  dataService,
  MutationKeys,
  slackAppName,
  nameSlackManifest,
} from 'librechat-data-provider';
import type { ConfigureSlackApp, SlackWorkspaceManifest } from 'librechat-data-provider';
import { ManifestView, slackCreateUrl } from '~/components/SidePanel/Agents/ChannelSetup';
import { useCopyToClipboard, useLocalize } from '~/hooks';
import { channelErrorLabel } from '~/utils/channelErrors';
import { Body, Footer } from '../../Frame';
import { IdError, validId } from '../ids';
import useNotify from '../../useNotify';

/** Slack's limit for an app name. */
const NAME_LENGTH = 35;
/** The characters Slack refuses in a name; they are dropped as they are typed. */
const REFUSED = /[^\p{L}\p{M}\p{N} ._-]/gu;

const FIELDS = [
  ['appId', 'com_ui_slack_apps_app_id'],
  ['clientId', 'com_ui_slack_apps_client_id'],
  ['clientSecret', 'com_ui_slack_apps_client_secret'],
  ['signingSecret', 'com_ui_slack_apps_signing_secret'],
] as const;

type Values = Record<(typeof FIELDS)[number][0], string>;

const empty: Values = { appId: '', clientId: '', clientSecret: '', signingSecret: '' };

/**
 * Step 1: make the app in Slack from the shared manifest, then paste its four values. Both halves
 * stay mounted as one component, so going back and forth keeps what was typed.
 */
export default function Create({
  principalKey,
  manifest: shared,
  values,
  busy,
  heading,
  onValues,
  onSaved,
  onCancel,
}: {
  principalKey: string;
  manifest?: SlackWorkspaceManifest;
  /** The app was made in Slack; its values are next. */
  values: boolean;
  busy: boolean;
  heading: (text: string) => React.ReactNode;
  /** `paste`: the manifest used had no addresses, so a second one is pasted later. */
  onValues: (paste?: boolean) => void;
  onSaved: (appId: string) => void;
  onCancel: () => void;
}) {
  const localize = useLocalize();
  const id = useId();
  const client = useQueryClient();
  const notify = useNotify();
  const [name, setName] = useState('LibreChat');
  const [form, setForm] = useState<Values>(empty);
  /** Set by a Save that had a malformed ID; the message leaves once the ID is right. */
  const [tried, setTried] = useState(false);
  const [copied, setCopied] = useState(false);
  /** Credentials travel through a ref so React Query's mutation cache never holds the secrets. */
  const submission = useRef<ConfigureSlackApp | null>(null);
  const manifest = shared ? JSON.stringify(nameSlackManifest(shared, name), null, 2) : '';
  const copy = useCopyToClipboard({ text: manifest });
  const clean = slackAppName(name);
  let nameError: string | null = null;
  if (Array.from(name.trim()).length > NAME_LENGTH)
    nameError = localize('com_ui_slack_app_name_too_long', { 0: NAME_LENGTH });
  else if (!clean) nameError = localize('com_ui_slack_app_name_required');
  /** The values view takes the name field only for a name to correct, and then keeps it. */
  const [correcting, setCorrecting] = useState(false);
  if (values && nameError && !correcting) setCorrecting(true);
  /* Lets LibreChat answer the address check Slack sends for the app being created. A failure
     costs only that: Slack offers Retry once the app is saved. */
  const { mutate: announce } = useMutation({ mutationFn: () => dataService.openSlackSetup() });
  useEffect(() => announce(), [announce]);
  /** Whether the manifest taken to Slack lacked the addresses, decided when it was taken. */
  const taken = useRef<boolean>();
  const take = () => {
    taken.current = shared != null && !shared.settings.event_subscriptions;
    announce();
  };
  const save = useMutation({
    mutationKey: [MutationKeys.slackApps, principalKey, 'save'],
    mutationFn: async () => {
      const input = submission.current;
      if (!input) throw new Error('Missing app registration');
      try {
        return await dataService.configureSlackApp(input);
      } finally {
        submission.current = null;
      }
    },
    onSuccess: async (app) => {
      await client.invalidateQueries([QueryKeys.slackApps, principalKey]);
      notify.success('com_ui_slack_apps_saved');
      onSaved(app.appId);
    },
    /* The app may be saved already, or the right to save it gone: both reads are made again. */
    onError: (error) => {
      notify.error(channelErrorLabel(error, 'com_ui_slack_apps_save_error'));
      return Promise.all([
        client.invalidateQueries([QueryKeys.slackApps, principalKey]),
        client.invalidateQueries([QueryKeys.slackWorkspaces, principalKey]),
      ]);
    },
  });
  const disabled = busy || save.isLoading;
  const ready = !nameError && FIELDS.every(([field]) => form[field] !== '');

  const nameField = (
    <div className="flex flex-col gap-1">
      <Label variant="field" htmlFor={`${id}-name`}>
        {localize('com_ui_slack_app_name')}
      </Label>
      <Input
        id={`${id}-name`}
        autoComplete="off"
        maxLength={200}
        placeholder="LibreChat"
        value={name}
        disabled={disabled}
        aria-invalid={nameError != null || undefined}
        aria-describedby={nameError ? `${id}-name-error` : undefined}
        onChange={(event) => setName(event.target.value.replace(/\s/g, ' ').replace(REFUSED, ''))}
      />
      {nameError && (
        <p id={`${id}-name-error`} role="alert" className="text-text-destructive text-sm">
          {nameError}
        </p>
      )}
    </div>
  );

  if (!values) {
    const label = (
      <>
        {localize('com_ui_channels_create_in_slack')}
        <ExternalLink className="size-4" aria-hidden="true" />
      </>
    );
    return (
      <Body>
        <div className="flex flex-col gap-4">
          {heading(localize('com_ui_slack_create_app'))}
          {nameField}
          <div className="flex flex-col gap-3">
            {manifest !== '' && !nameError && !busy && (
              <Button asChild className="w-full">
                <a
                  href={slackCreateUrl(manifest)}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={() => {
                    take();
                    onValues(taken.current);
                  }}
                >
                  {label}
                </a>
              </Button>
            )}
            {manifest !== '' && (nameError || busy) && (
              <Button type="button" className="w-full" disabled>
                {label}
              </Button>
            )}
            {manifest !== '' && (
              <ManifestView
                id={`${id}-manifest`}
                text={manifest}
                copied={copied}
                onCopy={() => {
                  take();
                  copy(setCopied);
                }}
                defaultOpen={false}
                fallback
              />
            )}
            <Button
              type="button"
              variant="ghost"
              size="dense"
              /* The padding sits outside the label, which lines up with the column. */
              className="-ms-3 self-start"
              disabled={busy}
              onClick={() => onValues(taken.current)}
            >
              {localize('com_ui_slack_have_app')}
            </Button>
          </div>
        </div>
      </Body>
    );
  }

  return (
    <>
      <Body>
        <form
          id={`${id}-form`}
          noValidate
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!ready || disabled) return;
            const wrong = (['appId', 'clientId'] as const).find(
              (field) => !validId(field, form[field]),
            );
            if (wrong) {
              setTried(true);
              document.getElementById(`${id}-${wrong}`)?.focus();
              return;
            }
            submission.current = { ...form, name: clean };
            save.mutate();
          }}
        >
          {heading(localize('com_ui_slack_app_values'))}
          <Button asChild variant="inline-link" className="self-start">
            <a href="https://api.slack.com/apps" target="_blank" rel="noopener noreferrer">
              {localize('com_ui_slack_basic_info')}
              <ExternalLink className="size-3.5" aria-hidden="true" />
            </a>
          </Button>
          {correcting && nameField}
          {FIELDS.map(([field, label]) => {
            const secret = field === 'clientSecret' || field === 'signingSecret';
            const wrong =
              tried && (field === 'appId' || field === 'clientId') && !validId(field, form[field]);
            const props = {
              id: `${id}-${field}`,
              required: true,
              autoComplete: secret ? 'new-password' : 'off',
              maxLength: field === 'appId' ? 256 : 512,
              value: form[field],
              disabled,
              onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
                setForm({ ...form, [field]: event.target.value.trim() }),
            };
            return (
              <div key={field} className="flex flex-col gap-1">
                <Label variant="field" htmlFor={`${id}-${field}`}>
                  {localize(label)}
                </Label>
                {secret ? (
                  <SecretInput {...props} data-lpignore="true" data-1p-ignore="true" />
                ) : (
                  <Input
                    {...props}
                    aria-invalid={wrong || undefined}
                    aria-describedby={wrong ? `${id}-${field}-error` : undefined}
                  />
                )}
                {wrong && <IdError id={`${id}-${field}-error`} field={field} />}
              </div>
            );
          })}
        </form>
      </Body>
      <Footer>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" disabled={save.isLoading} onClick={onCancel}>
            {localize('com_ui_cancel')}
          </Button>
          <Button
            type="submit"
            form={`${id}-form`}
            variant="submit"
            disabled={disabled || !ready}
            aria-busy={save.isLoading}
          >
            {save.isLoading && <Spinner className="size-4" aria-hidden="true" />}
            {localize('com_ui_save')}
          </Button>
        </div>
      </Footer>
    </>
  );
}
