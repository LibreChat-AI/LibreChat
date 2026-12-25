import { useEffect, useId, useRef, useState } from 'react';
import { isAxiosError } from 'axios';
import { ExternalLink } from 'lucide-react';
import { CopyButton } from '@librechat/chat/components';
import { dataService, MutationKeys, QueryKeys } from 'librechat-data-provider';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Input,
  Label,
  Button,
  Spinner,
  SecretInput,
  AlertDialog,
  labelVariants,
  AlertDialogTitle,
  AlertDialogHeader,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
} from '@librechat/client';
import type { ConfigureSlackApp, SlackAppRegistration } from 'librechat-data-provider';
import { ManifestView } from '~/components/SidePanel/Agents/ChannelSetup';
import { useAuthContext, useCopyToClipboard, useLocalize } from '~/hooks';
import { channelErrorLabel } from '~/utils/channelErrors';
import { ErrorCard } from '~/components/ui';
import { IdError, validId } from './ids';
import useNotify from '../useNotify';
import Loading from '../Loading';

/** The edits, with the app revision they started from so a concurrent change is refused. */
type Secrets = {
  name: string;
  clientId: string;
  clientSecret: string;
  signingSecret: string;
  revision: string;
};

/** The app's optional label in LibreChat; blank shows its Slack app ID. */
export function NameField({
  id,
  value,
  disabled,
  onChange,
}: {
  id: string;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const localize = useLocalize();
  return (
    <div className="flex flex-col gap-1">
      <Label variant="field" htmlFor={id}>
        {localize('com_ui_name')}{' '}
        <span className="text-text-secondary text-xs font-normal">
          {localize('com_ui_optional')}
        </span>
      </Label>
      <Input
        id={id}
        autoComplete="off"
        maxLength={100}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}

function Url({ label, value }: { label: string; value: string }) {
  const localize = useLocalize();
  const id = useId();
  const [copied, setCopied] = useState(false);
  const copy = useCopyToClipboard({ text: value });
  return (
    <div className="flex flex-col gap-1">
      <Label variant="field" htmlFor={id}>
        {label}
      </Label>
      <div className="flex items-center gap-2">
        <Input id={id} readOnly value={value} onFocus={(event) => event.target.select()} />
        <CopyButton
          isCopied={copied}
          onClick={() => copy(setCopied)}
          iconOnly
          label={localize('com_ui_slack_apps_copy_setting', { 0: label })}
        />
      </div>
    </div>
  );
}

function Manifest({ text }: { text: string }) {
  const id = useId();
  const [copied, setCopied] = useState(false);
  const copy = useCopyToClipboard({ text });
  return (
    <ManifestView
      id={id}
      text={text}
      copied={copied}
      onCopy={() => copy(setCopied)}
      defaultOpen={false}
    />
  );
}

/**
 * Edit app: the Slack app's connection URLs, and its credentials for rotation. A blank secret
 * keeps the stored one; the save carries the app's revision so a concurrent edit is refused.
 */
export default function App({
  appId,
  principalKey,
  busy,
  onRemoved,
}: {
  appId: string;
  principalKey: string;
  busy: boolean;
  /** The app is gone, so the view it was opened from may be too. */
  onRemoved: () => void;
}) {
  const localize = useLocalize();
  const id = useId();
  const client = useQueryClient();
  const notify = useNotify();
  const { user } = useAuthContext();
  const [form, setForm] = useState<Secrets | null>(null);
  /** Set by a Save that had a malformed client ID. */
  const [checked, setChecked] = useState(false);
  /** Credentials travel through a ref so React Query's mutation cache never holds the secrets. */
  const submission = useRef<ConfigureSlackApp | null>(null);
  /** The app as it was when Remove app opened, so its revision fences the call. */
  const [confirm, setConfirm] = useState<SlackAppRegistration | null>(null);
  const removeRef = useRef<HTMLButtonElement | null>(null);
  const apps = useInfiniteQuery(
    [QueryKeys.slackApps, principalKey],
    ({ pageParam }: { pageParam?: string }) => dataService.getSlackApps(pageParam),
    { getNextPageParam: (page) => page.next },
  );
  const page = apps.data?.pages.find((page) => page.apps.some((app) => app.appId === appId));
  const app = page?.apps.find((app) => app.appId === appId);
  const setup = page?.setup;
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = apps;
  /** A failed page stops the search; Retry refetches the loaded pages and lets it resume. */
  const failed = apps.isError;
  useEffect(() => {
    if (!app && !failed && hasNextPage && !isFetchingNextPage) void fetchNextPage();
  }, [app, failed, hasNextPage, isFetchingNextPage, fetchNextPage]);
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
    onSuccess: () => {
      setForm(null);
      notify.success('com_ui_slack_apps_saved');
    },
    /* A refused save drops the edits, so the form reloads the app as it now stands. */
    onError: (error) => {
      if (isAxiosError(error) && error.response?.status === 409) setForm(null);
      notify.error(channelErrorLabel(error, 'com_ui_slack_apps_error'));
    },
    /* Workspaces carry the app's name, which the agent builder shows too. */
    onSettled: () =>
      Promise.all([
        client.invalidateQueries([QueryKeys.slackApps, principalKey]),
        client.invalidateQueries([QueryKeys.slackWorkspaces, principalKey]),
        client.invalidateQueries([QueryKeys.agentChannels]),
      ]),
  });

  const remove = useMutation({
    mutationKey: [MutationKeys.slackApps, principalKey, 'remove'],
    mutationFn: (target: SlackAppRegistration) =>
      dataService.removeSlackApp(target.appId, target.revision),
    onSuccess: async () => {
      setConfirm(null);
      notify.success('com_ui_slack_apps_removed');
      /* Removing an app also removes its disconnected workspaces, which the agent builder lists. */
      await Promise.all([
        client.invalidateQueries([QueryKeys.slackApps, principalKey]),
        client.invalidateQueries([QueryKeys.slackWorkspaces, principalKey]),
        client.invalidateQueries([QueryKeys.agentChannels]),
      ]);
      onRemoved();
    },
    /* A refused removal closes the confirmation; reopening it confirms the app as it is now. */
    onError: (error) => {
      if (isAxiosError(error) && error.response?.status === 409) setConfirm(null);
      notify.error(channelErrorLabel(error, 'com_ui_slack_apps_remove_error'));
      return client.invalidateQueries([QueryKeys.slackApps, principalKey]);
    },
  });

  if (!app && !failed && (apps.isInitialLoading || hasNextPage)) return <Loading />;
  if (!app) {
    return (
      <ErrorCard
        message={localize(channelErrorLabel(apps.error, 'com_ui_slack_apps_error'))}
        action={{ label: localize('com_ui_retry'), onClick: () => void apps.refetch() }}
      />
    );
  }
  const values = form ?? {
    name: app.name ?? '',
    clientId: app.clientId,
    clientSecret: '',
    signingSecret: '',
    revision: app.revision,
  };
  /** A new client ID belongs to another OAuth client, so its secret cannot be kept. */
  const needsSecret = values.clientId !== app.clientId && !values.clientSecret;
  const wrong = checked && !validId('clientId', values.clientId);
  const dirty =
    form != null &&
    (values.name.trim() !== (app.name ?? '') ||
      values.clientId !== app.clientId ||
      values.clientSecret !== '' ||
      values.signingSecret !== '');
  const disabled = busy || save.isLoading || remove.isLoading;
  const manifest = app.manifest ? JSON.stringify(app.manifest, null, 2) : '';
  const suffix = `/${encodeURIComponent(user?.tenantId || '_')}/${encodeURIComponent(app.appId)}`;

  return (
    <div className="flex flex-col gap-6">
      {setup && (
        <section className="flex flex-col gap-3">
          <h3 className={labelVariants({ variant: 'section' })}>
            {localize('com_ui_slack_apps_urls')}
          </h3>
          <Url label={localize('com_ui_slack_apps_redirect')} value={setup.redirectUri} />
          <Url label={localize('com_ui_slack_apps_events')} value={setup.eventsBaseUrl + suffix} />
          <Url
            label={localize('com_ui_slack_apps_interactions')}
            value={setup.interactionsBaseUrl + suffix}
          />
          {setup.commandsBaseUrl && (
            <Url
              key={setup.commandsBaseUrl}
              label={localize('com_ui_slack_apps_commands')}
              value={setup.commandsBaseUrl.replace(/\/+$/, '') + suffix}
            />
          )}
        </section>
      )}
      {manifest !== '' && <Manifest key={manifest} text={manifest} />}
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!dirty || needsSecret || disabled) return;
          if (!validId('clientId', values.clientId)) {
            setChecked(true);
            document.getElementById(`${id}-clientId`)?.focus();
            return;
          }
          submission.current = {
            appId: app.appId,
            clientId: values.clientId,
            name: values.name.trim(),
            ...(values.clientSecret ? { clientSecret: values.clientSecret } : {}),
            ...(values.signingSecret ? { signingSecret: values.signingSecret } : {}),
            expectedRevision: values.revision,
          };
          save.mutate();
        }}
      >
        <h3 className={labelVariants({ variant: 'section' })}>
          {localize('com_ui_slack_apps_credentials')}
        </h3>
        <NameField
          id={`${id}-name`}
          value={values.name}
          disabled={disabled}
          onChange={(name) => setForm({ ...values, name })}
        />
        <div className="flex flex-col gap-1">
          <Label variant="field" htmlFor={`${id}-clientId`}>
            {localize('com_ui_slack_apps_client_id')}
          </Label>
          <Input
            id={`${id}-clientId`}
            required
            autoComplete="off"
            maxLength={512}
            value={values.clientId}
            disabled={disabled}
            onChange={(event) => setForm({ ...values, clientId: event.target.value.trim() })}
            aria-invalid={wrong || undefined}
            aria-describedby={wrong ? `${id}-clientId-error` : undefined}
          />
          {wrong && <IdError id={`${id}-clientId-error`} field="clientId" />}
        </div>
        {(
          [
            ['clientSecret', 'com_ui_slack_apps_client_secret'],
            ['signingSecret', 'com_ui_slack_apps_signing_secret'],
          ] as const
        ).map(([field, label]) => (
          <div key={field} className="flex flex-col gap-1">
            <Label variant="field" htmlFor={`${id}-${field}`}>
              {localize(label)}
            </Label>
            <SecretInput
              id={`${id}-${field}`}
              autoComplete="new-password"
              maxLength={512}
              placeholder="••••••••"
              required={field === 'clientSecret' && needsSecret}
              value={values[field]}
              disabled={disabled}
              aria-describedby={`${id}-keep`}
              data-lpignore="true"
              data-1p-ignore="true"
              onChange={(event) => setForm({ ...values, [field]: event.target.value.trim() })}
            />
          </div>
        ))}
        <p id={`${id}-keep`} className="text-text-secondary text-xs">
          {localize('com_ui_slack_apps_secret_keep')}
        </p>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button asChild variant="inline-link" className="w-fit">
            <a href="https://api.slack.com/apps" target="_blank" rel="noopener noreferrer">
              {localize('com_ui_slack_apps_dashboard')}
              <ExternalLink className="size-3.5" aria-hidden="true" />
            </a>
          </Button>
          <div className="flex items-center gap-2">
            <Button
              ref={removeRef}
              type="button"
              variant="outline"
              disabled={disabled}
              onClick={() => {
                remove.reset();
                setConfirm(app);
              }}
            >
              {localize('com_ui_slack_apps_remove')}
            </Button>
            <Button
              type="submit"
              variant="submit"
              disabled={disabled || !dirty || needsSecret}
              aria-busy={save.isLoading}
            >
              {save.isLoading && <Spinner className="size-4" aria-hidden="true" />}
              {localize('com_ui_save')}
            </Button>
          </div>
        </div>
      </form>
      <AlertDialog
        open={confirm !== null}
        onOpenChange={(next) => {
          if (!next && !remove.isLoading) setConfirm(null);
        }}
      >
        <AlertDialogContent
          className="w-11/12 max-w-md"
          onCloseAutoFocus={(event) => {
            if (removeRef.current?.isConnected) {
              event.preventDefault();
              removeRef.current.focus();
            }
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>{localize('com_ui_slack_apps_remove_title')}</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-1 text-sm">
                <p className="text-text-primary font-medium">{confirm?.name || confirm?.appId}</p>
                <p className="text-text-secondary">
                  {localize('com_ui_slack_apps_confirm_remove')}
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel asChild className="mt-0">
              <Button type="button" variant="outline" disabled={remove.isLoading}>
                {localize('com_ui_cancel')}
              </Button>
            </AlertDialogCancel>
            <Button
              type="button"
              variant="destructive"
              disabled={busy || remove.isLoading || confirm === null}
              aria-busy={remove.isLoading}
              onClick={() => {
                if (confirm) remove.mutate(confirm);
              }}
            >
              {remove.isLoading && <Spinner className="size-4" aria-hidden="true" />}
              {localize('com_ui_slack_apps_remove')}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
