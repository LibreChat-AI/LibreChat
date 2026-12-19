import { useEffect, useId, useRef, useState } from 'react';
import { isAxiosError } from 'axios';
import { ExternalLink } from 'lucide-react';
import { CopyButton } from '@librechat/chat/components';
import { dataService, MutationKeys, QueryKeys } from 'librechat-data-provider';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  Input,
  Label,
  Button,
  Spinner,
  SecretInput,
  labelVariants,
} from '@librechat/client';
import type { ConfigureSlackApp, SlackAppRegistration } from 'librechat-data-provider';
import { useAuthContext, useCopyToClipboard, useLocalize } from '~/hooks';
import { channelErrorLabel } from '~/utils/channelErrors';
import { ErrorCard } from '~/components/ui';
import Loading from '../Loading';

/** The edits, with the app revision they started from so a concurrent change is refused. */
type Secrets = { clientId: string; clientSecret: string; signingSecret: string; revision: string };

function Url({ label, value }: { label: string; value: string }) {
  const localize = useLocalize();
  const id = useId();
  const [copied, setCopied] = useState(false);
  const copy = useCopyToClipboard({ text: value });
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id}>{label}</Label>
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

/**
 * Edit app: the Slack app's connection URLs, and its credentials for rotation. A blank secret
 * keeps the stored one; the save carries the app's revision so a concurrent edit is refused.
 */
export default function App({
  appId,
  principalKey,
  busy,
}: {
  appId: string;
  principalKey: string;
  busy: boolean;
}) {
  const localize = useLocalize();
  const id = useId();
  const client = useQueryClient();
  const { user } = useAuthContext();
  const [form, setForm] = useState<Secrets | null>(null);
  /** Credentials travel through a ref so React Query's mutation cache never holds the secrets. */
  const submission = useRef<ConfigureSlackApp | null>(null);
  const apps = useInfiniteQuery(
    [QueryKeys.slackApps, principalKey],
    ({ pageParam }: { pageParam?: string }) => dataService.getSlackApps(pageParam),
    { getNextPageParam: (page) => page.next },
  );
  const app: SlackAppRegistration | undefined = apps.data?.pages
    .flatMap((page) => page.apps)
    .find((one) => one.appId === appId);
  const setup = apps.data?.pages[0]?.setup;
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
    onSuccess: () => setForm(null),
    /* A refused save drops the edits, so the form reloads the app as it now stands. */
    onError: (error) => {
      if (isAxiosError(error) && error.response?.status === 409) setForm(null);
    },
    onSettled: () => client.invalidateQueries([QueryKeys.slackApps, principalKey]),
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
    clientId: app.clientId,
    clientSecret: '',
    signingSecret: '',
    revision: app.revision,
  };
  /** A new client ID belongs to another OAuth client, so its secret cannot be kept. */
  const needsSecret = values.clientId !== app.clientId && !values.clientSecret;
  const dirty =
    form != null &&
    (values.clientId !== app.clientId || values.clientSecret !== '' || values.signingSecret !== '');
  const disabled = busy || save.isLoading;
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
        </section>
      )}
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!dirty || needsSecret || disabled) return;
          submission.current = {
            appId: app.appId,
            clientId: values.clientId,
            ...(app.name ? { name: app.name } : {}),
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
        {save.isSuccess && (
          <Alert variant="success" role="status">
            {localize('com_ui_slack_apps_saved')}
          </Alert>
        )}
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${id}-clientId`}>{localize('com_ui_slack_apps_client_id')}</Label>
          <Input
            id={`${id}-clientId`}
            required
            autoComplete="off"
            maxLength={512}
            value={values.clientId}
            disabled={disabled}
            onChange={(event) => setForm({ ...values, clientId: event.target.value.trim() })}
          />
        </div>
        {(
          [
            ['clientSecret', 'com_ui_slack_apps_client_secret'],
            ['signingSecret', 'com_ui_slack_apps_signing_secret'],
          ] as const
        ).map(([field, label]) => (
          <div key={field} className="flex flex-col gap-1">
            <Label htmlFor={`${id}-${field}`}>{localize(label)}</Label>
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
        {save.isError && (
          <Alert variant="error">
            {localize(channelErrorLabel(save.error, 'com_ui_slack_apps_error'))}
          </Alert>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button asChild variant="inline-link" className="w-fit">
            <a href="https://api.slack.com/apps" target="_blank" rel="noopener noreferrer">
              {localize('com_ui_slack_apps_dashboard')}
              <ExternalLink className="size-3.5" aria-hidden="true" />
            </a>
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
      </form>
    </div>
  );
}
