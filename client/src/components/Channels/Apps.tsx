import { useId, useRef, useState } from 'react';
import { MessageSquare, ExternalLink, Plus } from 'lucide-react';
import { dataService, MutationKeys, QueryKeys } from 'librechat-data-provider';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  EmptyState,
  Alert,
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Chip,
  SecretInput,
  FilterInput,
  labelVariants,
  Button,
  Input,
  Label,
  OGDialog,
  OGDialogTemplate,
  Spinner,
} from '@librechat/client';
import type {
  ConfigureSlackApp,
  SlackAppRegistration,
  SlackWorkspace,
} from 'librechat-data-provider';
import type { ReactNode, ChangeEvent } from 'react';
import type { TranslationKeys } from '~/hooks';
import SharedLinkCopyButton from '~/components/Conversations/ConvoOptions/SharedLinkCopyButton';
import { ManifestView, slackCreateUrl } from '~/components/SidePanel/Agents/ChannelSetup';
import { useAuthContext, useCopyToClipboard, useLocalize } from '~/hooks';
import { ScrollSentinel, ErrorCard } from '~/components/ui';
import { channelErrorLabel } from '~/utils/channelErrors';
import Configuration from './Configuration';
import Loading from './Loading';
import Entry from './Entry';

/** Organization administrators own the Slack app; operators only provide its callback service. */
export default function Apps({
  principalKey,
  busy,
  onInstall,
  workspaces = [],
  renderWorkspace,
  canManage = true,
  configured = true,
  hasMoreWorkspaces = false,
  nested,
  onLoadMore,
  loadingMore = false,
  loadFailed = false,
}: {
  principalKey: string;
  busy: boolean;
  onInstall: (appId: string) => void;
  workspaces?: SlackWorkspace[];
  renderWorkspace?: (workspace: SlackWorkspace) => ReactNode;
  canManage?: boolean;
  configured?: boolean;
  hasMoreWorkspaces?: boolean;
  /** Dialogs the workspace rows open; they render inside the app dialog so they stack above it. */
  nested?: ReactNode;
  /** Loads the next page of workspaces, so the app dialog can page its own list. */
  onLoadMore?: () => void;
  loadingMore?: boolean;
  loadFailed?: boolean;
}) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const id = useId();
  const client = useQueryClient();
  const [form, setForm] = useState<ConfigureSlackApp | null>(null);
  const [confirm, setConfirm] = useState<SlackAppRegistration | null>(null);
  const actionRef = useRef<HTMLElement | null>(null);
  const rowRef = useRef<HTMLElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const submission = useRef<ConfigureSlackApp | null>(null);
  const original = useRef({ name: '', clientId: '' });
  const [saved, setSaved] = useState(false);
  const [manifestCopied, setManifestCopied] = useState(false);
  const [search, setSearch] = useState('');
  const [managing, setManaging] = useState<string | null>(null);
  const apps = useInfiniteQuery(
    [QueryKeys.slackApps, principalKey],
    ({ pageParam }: { pageParam?: string }) => dataService.getSlackApps(pageParam),
    { getNextPageParam: (page) => page.next, enabled: canManage && configured },
  );
  const refresh = async () => {
    await Promise.all([
      client.invalidateQueries([QueryKeys.slackApps, principalKey]),
      client.invalidateQueries([QueryKeys.slackWorkspaces, principalKey]),
      client.invalidateQueries([QueryKeys.agentChannels]),
    ]);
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
    onSuccess: async () => {
      setSearch('');
      setForm(null);
      setManaging(null);
      setSaved(true);
      await refresh();
    },
  });
  const remove = useMutation({
    mutationKey: [MutationKeys.slackApps, principalKey, 'remove'],
    mutationFn: (app: SlackAppRegistration) => dataService.removeSlackApp(app.appId, app.revision),
    onSuccess: async () => {
      await refresh();
      setConfirm(null);
      setManaging(null);
    },
  });
  const disabled = busy || save.isLoading || remove.isLoading || !canManage || !configured;
  const dirty = Boolean(
    form &&
      (!form.expectedRevision ||
        (form.name?.trim() ?? '') !== original.current.name ||
        form.clientId.trim() !== original.current.clientId ||
        form.clientSecret?.trim() ||
        form.signingSecret?.trim()),
  );
  const page = apps.data?.pages[0];
  const manifestText = page?.setup?.manifest ? JSON.stringify(page.setup.manifest, null, 2) : '';
  const copyManifest = useCopyToClipboard({ text: manifestText });
  const registrations =
    canManage && configured ? (apps.data?.pages.flatMap((p) => p.apps) ?? []) : [];
  const appIds = [
    ...new Set([
      ...registrations.map((app) => app.appId),
      ...workspaces.map((workspace) => workspace.appId),
    ]),
  ];
  const registrationsById = new Map(registrations.map((app) => [app.appId, app]));
  const workspaceAppNames = new Map(
    workspaces.map((workspace) => [workspace.appId, workspace.appName]),
  );
  const appName = (appId: string) =>
    registrationsById.get(appId)?.name || workspaceAppNames.get(appId);
  const query = search.trim().toLocaleLowerCase();
  const matchesApp = (appId: string) =>
    appId.toLocaleLowerCase().includes(query) ||
    appName(appId)?.toLocaleLowerCase().includes(query) === true;
  const matches = (appId: string) =>
    !query ||
    matchesApp(appId) ||
    workspaces.some(
      (workspace) =>
        workspace.appId === appId && workspace.teamName.toLocaleLowerCase().includes(query),
    );
  const managedApp = managing ? registrationsById.get(managing) : undefined;
  const managedChildren = workspaces.filter((workspace) => workspace.appId === managing);
  const managed = managing != null && appIds.includes(managing);
  const managedName = (managing && (appName(managing) || managing)) || '';
  const canInstall = Boolean(
    managedApp &&
      canManage &&
      configured &&
      page?.canManage &&
      page.configured &&
      !hasMoreWorkspaces &&
      !managedChildren.some((workspace) => workspace.status === 'active'),
  );
  const edit = (app?: SlackAppRegistration) => {
    save.reset();
    remove.reset();
    setSaved(false);
    original.current = { name: app?.name?.trim() ?? '', clientId: app?.clientId.trim() ?? '' };
    setForm({
      appId: app?.appId ?? '',
      clientId: app?.clientId ?? '',
      name: app?.name ?? '',
      clientSecret: '',
      signingSecret: '',
      expectedRevision: app?.revision,
    });
  };
  const close = () => {
    if (save.isLoading) return;
    setForm(null);
    save.reset();
  };
  return (
    <section className="space-y-3" aria-labelledby={`${id}-title`}>
      <h3 ref={headingRef} id={`${id}-title`} tabIndex={-1} className="sr-only">
        {localize('com_ui_slack_apps_title')}
      </h3>
      <div className="flex items-center gap-3">
        <FilterInput
          inputId={`${id}-search`}
          surface="transparent"
          size="default"
          containerClassName="min-w-0 flex-1"
          label={localize('com_ui_slack_search')}
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        {canManage && configured && page?.canManage && page.configured && (
          <Button
            variant="outline"
            disabled={disabled}
            onClick={(event) => {
              actionRef.current = event.currentTarget;
              edit();
            }}
          >
            <Plus className="size-theme-icon" aria-hidden="true" />
            {localize('com_ui_slack_apps_add')}
          </Button>
        )}
      </div>
      {apps.isInitialLoading && <Loading />}
      {apps.isError && (
        <ErrorCard
          message={localize(channelErrorLabel(apps.error, 'com_ui_slack_apps_error'))}
          action={{
            label: localize('com_ui_retry'),
            disabled,
            onClick: () => {
              save.reset();
              remove.reset();
              void apps.refetch();
            },
          }}
        />
      )}
      {saved && (
        <Alert variant="success" role="status">
          {localize('com_ui_slack_apps_saved')}
        </Alert>
      )}
      <OGDialog
        open={managed}
        triggerRef={rowRef}
        onOpenChange={(open) => {
          if (!open && !busy) setManaging(null);
        }}
      >
        <OGDialogTemplate
          className="max-w-xl"
          title={managedName}
          headerClassName="me-10 text-start [overflow-wrap:anywhere]"
          mainClassName="max-h-[65dvh] overflow-y-auto"
          showCloseButton
          showCancelButton={false}
          footerClassName="hidden"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (rowRef.current?.isConnected) rowRef.current.focus();
            else headingRef.current?.focus();
          }}
          main={
            <div className="flex flex-col gap-6">
              <section aria-labelledby={`${id}-app-id`} className="flex flex-col gap-2">
                <h3 id={`${id}-app-id`} className={labelVariants({ variant: 'section' })}>
                  {localize('com_ui_slack_apps_app_id')}
                </h3>
                <SharedLinkCopyButton
                  sharedLink={managing ?? ''}
                  labelledBy={`${id}-app-id`}
                  align="start"
                  copyLabel={localize('com_ui_slack_apps_copy_app_id')}
                  copiedMessage={localize('com_ui_copied')}
                />
              </section>
              {managedApp && (
                <div className="flex flex-col gap-4">
                  <div className="flex items-center gap-3">
                    <h3 className="text-text-primary min-w-0 flex-1 text-sm font-medium">
                      {localize('com_ui_slack_apps_credentials')}
                    </h3>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={disabled}
                      aria-label={localize('com_ui_slack_apps_edit_named', {
                        0: managedName,
                      })}
                      onClick={(event) => {
                        actionRef.current = event.currentTarget;
                        edit(managedApp);
                      }}
                    >
                      {localize('com_ui_manage')}
                    </Button>
                  </div>
                  {page?.setup && (
                    <Configuration
                      app={managedApp}
                      setup={page.setup}
                      tenantId={user?.tenantId || '_'}
                      disabled={disabled || Boolean(form)}
                    />
                  )}
                </div>
              )}
              {(managedChildren.length > 0 || canInstall || hasMoreWorkspaces) && (
                <div className="flex flex-col gap-3">
                  <ul
                    aria-label={localize('com_ui_slack_workspaces_list')}
                    className="flex flex-col gap-4 empty:hidden"
                  >
                    {managedChildren.map((workspace) => renderWorkspace?.(workspace))}
                  </ul>
                  {onLoadMore && loadFailed && (
                    <ErrorCard
                      message={localize('com_ui_slack_workspaces_error')}
                      action={{ label: localize('com_ui_retry'), onClick: onLoadMore }}
                    />
                  )}
                  {onLoadMore && (
                    <ScrollSentinel
                      hasMore={hasMoreWorkspaces}
                      loading={loadingMore}
                      disabled={loadFailed}
                      onReach={onLoadMore}
                    />
                  )}
                  {canInstall && (
                    <Button
                      variant="outline"
                      className="self-start"
                      disabled={disabled || Boolean(form)}
                      onClick={() => managing && onInstall(managing)}
                    >
                      <Plus className="size-theme-icon" aria-hidden="true" />
                      {localize('com_ui_slack_workspaces_connect')}
                    </Button>
                  )}
                </div>
              )}
              {nested}
              {managedApp && (
                <div className="flex justify-end">
                  <Button
                    type="button"
                    variant="destructive"
                    disabled={disabled}
                    aria-label={localize('com_ui_slack_apps_remove_named', { 0: managedName })}
                    onClick={(event) => {
                      actionRef.current = event.currentTarget;
                      remove.reset();
                      setConfirm(managedApp);
                    }}
                  >
                    {localize('com_ui_slack_apps_remove')}
                  </Button>
                </div>
              )}
            </div>
          }
        />
      </OGDialog>
      <OGDialog
        open={form !== null && canManage && configured}
        triggerRef={actionRef}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <OGDialogTemplate
          title={localize(
            form?.expectedRevision ? 'com_ui_slack_apps_update' : 'com_ui_slack_apps_add',
          )}
          className="max-w-md"
          mainClassName="max-h-[65dvh] overflow-y-auto"
          cancelDisabled={save.isLoading}
          onCloseAutoFocus={(event) => {
            if (actionRef.current?.isConnected) {
              event.preventDefault();
              actionRef.current.focus();
            }
          }}
          main={
            <div className="space-y-3">
              {form && !form.expectedRevision && manifestText !== '' && (
                <div className="space-y-2">
                  <Button asChild variant="outline">
                    <a
                      href={slackCreateUrl(manifestText)}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {localize('com_ui_channels_create_in_slack')}
                      <ExternalLink className="size-4" aria-hidden="true" />
                    </a>
                  </Button>
                  <ManifestView
                    id={`${id}-manifest`}
                    text={manifestText}
                    copied={manifestCopied}
                    onCopy={() => copyManifest(setManifestCopied)}
                    defaultOpen={false}
                    fallback
                  />
                </div>
              )}
              {form && (
                <form
                  id={`${id}-form`}
                  className="space-y-3"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (!dirty || disabled) return;
                    const { clientSecret, signingSecret, ...metadata } = form;
                    submission.current = {
                      ...metadata,
                      name: form.name?.trim() ?? '',
                      ...(clientSecret?.trim() ? { clientSecret: clientSecret.trim() } : {}),
                      ...(signingSecret?.trim() ? { signingSecret: signingSecret.trim() } : {}),
                    };
                    save.mutate();
                  }}
                >
                  <div className="space-y-1">
                    <Label htmlFor={`${id}-name`}>
                      {localize('com_ui_name')}{' '}
                      <span className="text-text-secondary text-xs">
                        {localize('com_ui_optional')}
                      </span>
                    </Label>
                    <Input
                      id={`${id}-name`}
                      autoComplete="off"
                      maxLength={100}
                      value={form.name ?? ''}
                      disabled={disabled}
                      onChange={(event) => setForm({ ...form, name: event.target.value })}
                    />
                  </div>
                  {(['appId', 'clientId', 'clientSecret', 'signingSecret'] as const).map(
                    (field) => {
                      const label = {
                        appId: 'com_ui_slack_apps_app_id',
                        clientId: 'com_ui_slack_apps_client_id',
                        clientSecret: 'com_ui_slack_apps_client_secret',
                        signingSecret: 'com_ui_slack_apps_signing_secret',
                      } as const;
                      const secret = field === 'clientSecret' || field === 'signingSecret';
                      const hasValue = Boolean(form.expectedRevision);
                      const statusText = localize(hasValue ? 'com_ui_set' : 'com_ui_unset');
                      const placeholder = hasValue ? '••••••••' : undefined;
                      const inputProps = {
                        id: `${id}-${field}`,
                        autoComplete: secret ? 'new-password' : 'off',
                        value: form[field] ?? '',
                        required:
                          !secret ||
                          !form.expectedRevision ||
                          (field === 'clientSecret' &&
                            form.clientId !== registrationsById.get(form.appId)?.clientId),
                        placeholder: secret ? placeholder : undefined,
                        maxLength: field === 'appId' ? 256 : 512,
                        disabled: disabled || (field === 'appId' && Boolean(form.expectedRevision)),
                        onChange: (event: ChangeEvent<HTMLInputElement>) =>
                          setForm({ ...form, [field]: event.target.value.trim() }),
                      };
                      return (
                        <div key={field} className="space-y-1">
                          <div className="flex items-center justify-between gap-2">
                            <Label htmlFor={`${id}-${field}`}>
                              {localize(label[field])}
                              {secret && <span className="sr-only"> ({statusText})</span>}
                            </Label>
                            {secret && (
                              <Chip tone={hasValue ? 'success' : 'neutral'} aria-hidden="true">
                                {statusText}
                              </Chip>
                            )}
                          </div>
                          {secret ? (
                            <SecretInput
                              {...inputProps}
                              data-lpignore="true"
                              data-1p-ignore="true"
                              controlsOnHover
                            />
                          ) : (
                            <Input {...inputProps} />
                          )}
                          {secret && hasValue && (
                            <p className="text-text-secondary text-xs">
                              {localize('com_ui_slack_apps_secret_keep')}
                            </p>
                          )}
                        </div>
                      );
                    },
                  )}
                  {(form.expectedRevision || manifestText === '') && (
                    <Button asChild variant="inline-link" className="w-fit">
                      <a
                        href="https://api.slack.com/apps"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {localize('com_ui_slack_apps_dashboard')}
                        <ExternalLink className="size-3.5" aria-hidden="true" />
                      </a>
                    </Button>
                  )}
                </form>
              )}
              {save.isError && (
                <Alert variant="error">
                  {localize(channelErrorLabel(save.error, 'com_ui_slack_apps_error'))}
                </Alert>
              )}
            </div>
          }
          selection={
            <Button
              type="submit"
              variant="submit"
              form={`${id}-form`}
              disabled={disabled || !dirty}
              aria-busy={save.isLoading}
            >
              {save.isLoading && <Spinner className="size-4" aria-hidden="true" />}
              {localize('com_ui_save')}
            </Button>
          }
        />
      </OGDialog>
      {!apps.isInitialLoading && !appIds.length && (
        <EmptyState icon={MessageSquare} title={localize('com_ui_slack_apps_empty')} />
      )}
      {query && appIds.length > 0 && !appIds.some(matches) && (
        <EmptyState icon={MessageSquare} title={localize('com_ui_slack_search_empty')} />
      )}
      <ul
        aria-label={localize('com_ui_slack_apps_title')}
        className="flex flex-col gap-4 empty:hidden"
      >
        {appIds.filter(matches).map((appId) => {
          const children = workspaces.filter((workspace) => workspace.appId === appId);
          const active = children.some((workspace) => workspace.status === 'active');
          let tone: 'success' | 'warning' | 'neutral' = 'neutral';
          let state = 'com_ui_slack_workspaces_disconnected';
          if (active) {
            tone = configured ? 'success' : 'warning';
            state = configured
              ? 'com_ui_slack_workspaces_active'
              : 'com_ui_slack_workspaces_unavailable';
          }
          const name = appName(appId) || appId;
          return (
            <Entry
              key={appId}
              name={name}
              status={{ tone, label: localize(state as TranslationKeys) }}
              label={localize('com_ui_slack_manage_named', { 0: name })}
              onManage={(event) => {
                rowRef.current = event.currentTarget;
                setManaging(appId);
              }}
            />
          );
        })}
      </ul>
      {(apps.hasNextPage || hasMoreWorkspaces) && (
        <p className="text-text-secondary text-xs">{localize('com_ui_slack_search_loaded')}</p>
      )}
      <ScrollSentinel
        hasMore={apps.hasNextPage === true}
        loading={apps.isFetchingNextPage}
        disabled={apps.isError}
        onReach={() => void apps.fetchNextPage({ cancelRefetch: false })}
      />
      <AlertDialog
        open={confirm !== null && canManage && configured}
        onOpenChange={(open) => {
          if (!open && !remove.isLoading) setConfirm(null);
        }}
      >
        <AlertDialogContent
          className="w-11/12 max-w-md"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (actionRef.current?.isConnected) actionRef.current.focus();
            else headingRef.current?.focus();
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>{localize('com_ui_slack_apps_remove_title')}</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-1 text-sm">
                {confirm && (
                  <p className="text-text-primary font-medium">
                    {confirm.name ? `${confirm.name} · ${confirm.appId}` : confirm.appId}
                  </p>
                )}
                <p className="text-text-secondary">
                  {localize('com_ui_slack_apps_confirm_remove')}
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          {remove.isError && (
            <Alert variant="error">
              {localize(channelErrorLabel(remove.error, 'com_ui_slack_apps_remove_error'))}
            </Alert>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel asChild className="mt-0">
              <Button type="button" variant="outline" disabled={remove.isLoading}>
                {localize('com_ui_cancel')}
              </Button>
            </AlertDialogCancel>
            <Button
              type="button"
              variant="destructive"
              disabled={disabled || !confirm}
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
    </section>
  );
}
