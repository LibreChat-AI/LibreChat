import { useEffect, useId, useRef, useState } from 'react';
import { ExternalLink, Plus } from 'lucide-react';
import { dataService, MutationKeys, QueryKeys } from 'librechat-data-provider';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Input,
  Label,
  Button,
  ErrorCard,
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
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import { useCopyToClipboard, useLocalize } from '~/hooks';
import { channelErrorLabel } from '~/utils/channelErrors';
import { ScrollSentinel } from '~/components/ui';
import { failedRead } from '~/utils/reload';
import { IdError, validId } from './ids';
import useNotify from '../useNotify';
import AddButton from '../AddButton';
import { NameField } from './App';
import Loading from '../Loading';
import Empty from '../Empty';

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
  const notify = useNotify();
  const [form, setForm] = useState<ConfigureSlackApp | null>(null);
  const [copied, setCopied] = useState(false);
  /** Set by a Save that had a malformed ID; the message leaves once the ID is right. */
  const [checked, setChecked] = useState(false);
  /** Credentials travel through a ref so React Query's mutation cache never holds the secrets. */
  const submission = useRef<ConfigureSlackApp | null>(null);
  const appsKey = [QueryKeys.slackApps, principalKey] as const;
  const apps = useInfiniteQuery(
    appsKey,
    ({ pageParam }: { pageParam?: string }) => dataService.getSlackApps(pageParam),
    { getNextPageParam: (page) => page.next },
  );
  const appsFailure = useQueryFailure(apps, principalKey, appsKey);
  /* Lets LibreChat answer the address check Slack sends for the app being created. A failure
     costs only that: Slack offers Retry once the app is saved. */
  const { mutate: openSetup } = useMutation({ mutationFn: () => dataService.openSlackSetup() });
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
    /* The dialog closes once the new app is listed, so focus has its add button to return to. */
    onSuccess: async () => {
      await client.invalidateQueries([QueryKeys.slackApps, principalKey]);
      setForm(null);
      notify.success('com_ui_slack_apps_saved');
    },
    onError: (error) => notify.error(channelErrorLabel(error, 'com_ui_slack_apps_error')),
  });
  const page = apps.data?.pages[0];
  const saved = apps.data?.pages.flatMap((one) => one.apps) ?? [];
  const registrations = saved.filter((app) => !active.has(app.appId));
  const manifest = page?.setup?.manifest ? JSON.stringify(page.setup.manifest, null, 2) : '';
  const copy = useCopyToClipboard({ text: manifest });
  /* Apps with an active workspace are left out, so keep reading pages until one can connect. */
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = apps;
  const unread = registrations.length === 0 && hasNextPage === true;
  const searching = apps.data !== undefined && appsFailure == null && unread;
  useEffect(() => {
    if (searching && !isFetchingNextPage) void fetchNextPage({ cancelRefetch: false });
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
  const settled = apps.data !== undefined && !failedRead(apps) && !unread;
  const none = settled && registrations.length === 0;
  const open = () => {
    save.reset();
    setChecked(false);
    setForm(empty);
    openSetup();
  };
  const label = (
    <>
      <Plus className="size-4" aria-hidden="true" />
      {localize('com_ui_slack_apps_add')}
    </>
  );

  return (
    <div className="flex flex-col gap-6">
      {((apps.isInitialLoading && !appsFailure) || searching) && <Loading />}
      {appsFailure && (
        <ErrorCard
          message={localize(channelErrorLabel(appsFailure.error, 'com_ui_slack_apps_load_error'))}
          manualRetryFailed={appsFailure.manualRetryFailed}
          action={retryAction(appsFailure, localize('com_ui_retry'))}
        />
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
              let title = (
                <p className="text-text-primary min-w-0 flex-1 truncate text-sm font-medium">
                  {name}
                </p>
              );
              if (pending)
                title = (
                  <p className="text-text-primary min-w-0 flex-1 truncate text-sm font-medium">
                    <Shimmer>{name}</Shimmer>
                  </p>
                );
              else if (!used.has(app.appId))
                title = (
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
                  {title}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="shrink-0"
                    disabled={disabled}
                    aria-label={localize('com_ui_slack_connect_named', { 0: name })}
                    onClick={() => {
                      setInstalling(app.appId);
                      onInstall(app.appId);
                    }}
                  >
                    {localize('com_ui_slack_workspaces_connect')}
                    <ExternalLink className="size-4" aria-hidden="true" />
                  </Button>
                </li>
              );
            })}
          </ul>
          <ScrollSentinel
            hasMore={apps.hasNextPage === true}
            loading={apps.isFetchingNextPage}
            disabled={appsFailure != null}
            onReach={() => void apps.fetchNextPage({ cancelRefetch: false })}
          />
          {settled && (
            <AddButton ref={addRef} disabled={disabled} onClick={open}>
              {label}
            </AddButton>
          )}
        </section>
      )}
      {none && (
        <Empty
          icon={SlackIcon}
          title={localize(saved.length ? 'com_ui_slack_apps_in_use' : 'com_ui_slack_apps_empty')}
          description={localize(
            saved.length ? 'com_ui_slack_apps_in_use_hint' : 'com_ui_slack_apps_empty_hint',
          )}
          action={
            <Button ref={addRef} type="button" disabled={disabled} onClick={open}>
              {label}
            </Button>
          }
        />
      )}
      <OGDialog
        open={form !== null}
        triggerRef={addRef}
        onOpenChange={(open) => {
          if (!open && !save.isLoading) setForm(null);
        }}
      >
        <OGDialogContent
          className="w-11/12 max-w-lg grid-cols-1"
          showCloseButton={false}
          /* A save closes it from code, and the empty state's button has become the list's. */
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            addRef.current?.focus();
          }}
        >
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
                const wrong = (['appId', 'clientId'] as const).find(
                  (field) => !validId(field, form[field].trim()),
                );
                if (wrong) {
                  setChecked(true);
                  document.getElementById(`${id}-${wrong}`)?.focus();
                  return;
                }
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
                    <Button asChild variant="outline">
                      <a
                        href={slackCreateUrl(manifest)}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={() => openSetup()}
                      >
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
                  const wrong =
                    checked &&
                    (field === 'appId' || field === 'clientId') &&
                    !validId(field, form[field]);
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
