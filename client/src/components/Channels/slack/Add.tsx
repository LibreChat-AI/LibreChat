import { useEffect, useId, useRef, useState } from 'react';
import { ExternalLink, Plus } from 'lucide-react';
import { dataService, MutationKeys, QueryKeys } from 'librechat-data-provider';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  Input,
  Label,
  Button,
  Shimmer,
  Spinner,
  OGDialog,
  SlackIcon,
  SecretInput,
  OGDialogClose,
  OGDialogTitle,
  OGDialogHeader,
  OGDialogContent,
  labelVariants,
} from '@librechat/client';
import type { ConfigureSlackApp } from 'librechat-data-provider';
import { ManifestView, slackCreateUrl } from '~/components/SidePanel/Agents/ChannelSetup';
import { ScrollSentinel, ErrorCard } from '~/components/ui';
import { useCopyToClipboard, useLocalize } from '~/hooks';
import { channelErrorLabel } from '~/utils/channelErrors';
import { NameField } from './App';
import Loading from '../Loading';

const FIELDS = [
  ['appId', 'com_ui_slack_apps_app_id'],
  ['clientId', 'com_ui_slack_apps_client_id'],
  ['clientSecret', 'com_ui_slack_apps_client_secret'],
  ['signingSecret', 'com_ui_slack_apps_signing_secret'],
] as const;

const empty: ConfigureSlackApp = {
  appId: '',
  clientId: '',
  name: '',
  clientSecret: '',
  signingSecret: '',
};

/**
 * Add workspace: connect a workspace through a saved Slack app, or create the app in Slack from
 * the shared manifest and enter its credentials once.
 */
export default function Add({
  principalKey,
  busy,
  used,
  active,
  onInstall,
  onEditApp,
}: {
  principalKey: string;
  busy: boolean;
  /** Apps a listed workspace uses; those are edited from their workspace. */
  used: Set<string>;
  /** Apps with an active workspace: Slack allows one per app, so they cannot connect another. */
  active: Set<string>;
  onInstall: (appId: string) => void;
  /** Opens Edit app for a saved app no workspace uses, so it can be rotated or removed. */
  onEditApp: (appId: string) => void;
}) {
  const localize = useLocalize();
  const id = useId();
  const client = useQueryClient();
  const [form, setForm] = useState<ConfigureSlackApp | null>(null);
  const [copied, setCopied] = useState(false);
  /** Credentials travel through a ref so React Query's mutation cache never holds the secrets. */
  const submission = useRef<ConfigureSlackApp | null>(null);
  const apps = useInfiniteQuery(
    [QueryKeys.slackApps, principalKey],
    ({ pageParam }: { pageParam?: string }) => dataService.getSlackApps(pageParam),
    { getNextPageParam: (page) => page.next },
  );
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
    onSuccess: async () => {
      setForm(null);
      await client.invalidateQueries([QueryKeys.slackApps, principalKey]);
    },
  });
  const page = apps.data?.pages[0];
  const registrations = (apps.data?.pages.flatMap((one) => one.apps) ?? []).filter(
    (app) => !active.has(app.appId),
  );
  const manifest = page?.setup?.manifest ? JSON.stringify(page.setup.manifest, null, 2) : '';
  const copy = useCopyToClipboard({ text: manifest });
  /* Apps with an active workspace are left out, so keep reading pages until one can connect. */
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = apps;
  const searching = apps.isSuccess && !apps.isError && registrations.length === 0 && hasNextPage;
  useEffect(() => {
    if (searching && !isFetchingNextPage) void fetchNextPage();
  }, [searching, isFetchingNextPage, fetchNextPage]);
  /** The app whose Add to workspace is running; its name shimmers until the connection settles. */
  const [installing, setInstalling] = useState<string | null>(null);
  const addRef = useRef<HTMLButtonElement | null>(null);
  const ready = Boolean(
    form?.appId.trim() &&
      form.clientId.trim() &&
      form.clientSecret?.trim() &&
      form.signingSecret?.trim(),
  );
  const disabled = busy || save.isLoading;

  return (
    <div className="flex flex-col gap-6">
      {(apps.isInitialLoading || searching) && <Loading />}
      {apps.isError && (
        <ErrorCard
          message={localize(channelErrorLabel(apps.error, 'com_ui_slack_apps_error'))}
          action={{ label: localize('com_ui_retry'), onClick: () => void apps.refetch() }}
        />
      )}
      {save.isSuccess && (
        <Alert variant="success" role="status">
          {localize('com_ui_slack_apps_saved')}
        </Alert>
      )}
      {registrations.length > 0 && (
        <section className="flex flex-col gap-1">
          <h3 className={labelVariants({ variant: 'section' })}>
            {localize('com_ui_slack_apps_title')}
          </h3>
          <ul className="flex flex-col">
            {registrations.map((app) => {
              const name = app.name || app.appId;
              const pending = busy && installing === app.appId;
              let label = (
                <p className="text-text-primary min-w-0 flex-1 truncate text-sm font-medium">
                  {name}
                </p>
              );
              if (pending)
                label = (
                  <p className="text-text-primary min-w-0 flex-1 truncate text-sm font-medium">
                    <Shimmer>{name}</Shimmer>
                  </p>
                );
              else if (!used.has(app.appId))
                label = (
                  <div className="min-w-0 flex-1">
                    <Button
                      type="button"
                      variant="inline-link"
                      className="max-w-full justify-start"
                      disabled={disabled}
                      aria-label={localize('com_ui_slack_edit_app_named', { 0: name })}
                      onClick={() => onEditApp(app.appId)}
                    >
                      <span className="truncate text-sm font-medium">{name}</span>
                    </Button>
                  </div>
                );
              return (
                <li key={app.appId} aria-label={name} className="flex items-center gap-3 py-2">
                  <span
                    aria-hidden="true"
                    className="border-border-light bg-surface-primary text-text-primary flex size-8 shrink-0 items-center justify-center rounded-lg border [&_svg]:size-4"
                  >
                    <SlackIcon />
                  </span>
                  {label}
                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    disabled={disabled}
                    aria-label={localize('com_ui_slack_connect_named', { 0: name })}
                    onClick={() => {
                      setInstalling(app.appId);
                      onInstall(app.appId);
                    }}
                  >
                    {localize('com_ui_slack_workspaces_connect')}
                  </Button>
                </li>
              );
            })}
          </ul>
          <ScrollSentinel
            hasMore={apps.hasNextPage === true}
            loading={apps.isFetchingNextPage}
            disabled={apps.isError}
            onReach={() => void apps.fetchNextPage({ cancelRefetch: false })}
          />
        </section>
      )}
      {apps.isSuccess && !searching && (
        <Button
          ref={addRef}
          type="button"
          variant="ghost"
          size="compact"
          className="self-start"
          disabled={disabled}
          onClick={() => {
            save.reset();
            setForm(empty);
          }}
        >
          <Plus className="size-4" aria-hidden="true" />
          {localize('com_ui_slack_apps_add')}
        </Button>
      )}
      <OGDialog
        open={form !== null}
        triggerRef={addRef}
        onOpenChange={(open) => {
          if (!open && !save.isLoading) setForm(null);
        }}
      >
        <OGDialogContent className="w-11/12 max-w-lg" showCloseButton={false}>
          <OGDialogHeader className="text-start">
            <OGDialogTitle>{localize('com_ui_slack_apps_add')}</OGDialogTitle>
          </OGDialogHeader>
          {form && (
            <form
              id={`${id}-form`}
              className="flex min-w-0 flex-col gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                if (!ready || disabled) return;
                submission.current = {
                  appId: form.appId.trim(),
                  clientId: form.clientId.trim(),
                  name: form.name?.trim() ?? '',
                  clientSecret: form.clientSecret?.trim(),
                  signingSecret: form.signingSecret?.trim(),
                };
                save.mutate();
              }}
            >
              {/* A stable gutter: opening the manifest never shifts the fields sideways. */}
              <div className="flex max-h-[60dvh] scrollbar-gutter-stable flex-col gap-3 overflow-y-auto">
                {manifest !== '' && (
                  <div className="flex flex-col items-start gap-2">
                    <Button asChild variant="default">
                      <a href={slackCreateUrl(manifest)} target="_blank" rel="noopener noreferrer">
                        {localize('com_ui_channels_create_in_slack')}
                        <ExternalLink className="size-4" aria-hidden="true" />
                      </a>
                    </Button>
                    <ManifestView
                      id={`${id}-manifest`}
                      text={manifest}
                      copied={copied}
                      onCopy={() => copy(setCopied)}
                      defaultOpen={false}
                      fallback
                    />
                  </div>
                )}
                <NameField
                  id={`${id}-name`}
                  value={form.name ?? ''}
                  disabled={disabled}
                  onChange={(name) => setForm({ ...form, name })}
                />
                {FIELDS.map(([field, label]) => {
                  const secret = field === 'clientSecret' || field === 'signingSecret';
                  const props = {
                    id: `${id}-${field}`,
                    required: true,
                    autoComplete: secret ? 'new-password' : 'off',
                    maxLength: field === 'appId' ? 256 : 512,
                    value: form[field] ?? '',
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
                        <Input {...props} />
                      )}
                    </div>
                  );
                })}
                {save.isError && (
                  <Alert variant="error">
                    {localize(channelErrorLabel(save.error, 'com_ui_slack_apps_error'))}
                  </Alert>
                )}
              </div>
              <div className="flex justify-end gap-2">
                <OGDialogClose asChild>
                  <Button type="button" variant="outline" disabled={save.isLoading}>
                    {localize('com_ui_cancel')}
                  </Button>
                </OGDialogClose>
                <Button
                  type="submit"
                  variant="submit"
                  disabled={disabled || !ready}
                  aria-busy={save.isLoading}
                >
                  {save.isLoading && <Spinner className="size-4" aria-hidden="true" />}
                  {localize('com_ui_save')}
                </Button>
              </div>
            </form>
          )}
        </OGDialogContent>
      </OGDialog>
    </div>
  );
}
