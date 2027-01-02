import { useEffect, useRef, useState } from 'react';
import { ListFilter, X } from 'lucide-react';
import { Alert, Button, Input, Label, ControlCombobox } from '@librechat/client';
import type { ConnectionChoice } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { EventFormModel } from './EventFields';
import type { Issue } from './health';
import {
  Reconnect,
  signInErrorText,
  useIntegrationSignIn,
} from '~/components/Nav/SettingsTabs/Integrations/Accounts';
import {
  useEventSetupAccess,
  useEventSetupConnections,
  useEventSetupMutations,
} from '~/data-provider/Events';
import {
  EventConditionsFields,
  EventConnectionField,
  EventTypeField,
  fieldLabel,
} from './EventFields';
import Webhooks from '~/components/Nav/SettingsTabs/Integrations/Webhooks';
import { ProviderIcon, sourceLabels } from '~/components/Events/Provider';
import { groupWords } from '~/components/SidePanel/Agents/Events/labels';
import Detail from '~/components/Nav/SettingsTabs/Integrations/Detail';
import { joinFailures, useQueryFailure } from '~/hooks/useLoadFailure';
import { Notice, recovery } from '~/components/Nav/Settings/Place';
import { setupErrorLabel } from '~/components/Events/errors';
import useNotify from '~/components/Channels/useNotify';
import { useAuthContext, useLocalize } from '~/hooks';
import LoadError from '~/components/ui/LoadError';
import { useConnectionIssues } from './health';

type Props = { id: string; f: EventFormModel; disabled: boolean };

export function Repositories({
  id,
  f,
  disabled,
  page = true,
  agentField = false,
}: Props & { page?: boolean; agentField?: boolean }) {
  const localize = useLocalize();
  const names = f.repositories;
  const invalid = f.repoError;
  const missing = !invalid && f.repoMissing;
  let error: 'com_ui_trigger_repo_invalid' | 'com_ui_trigger_repo_required' | null = null;
  if (invalid) {
    error = 'com_ui_trigger_repo_invalid';
  } else if (missing) {
    error = 'com_ui_trigger_repo_required';
  }
  let note:
    | 'com_ui_events_private_organization'
    | 'com_ui_trigger_repo_required'
    | 'com_ui_trigger_repo_all'
    | null = null;
  if (
    f.choice?.kind === 'github_token' &&
    f.actors === 'write' &&
    names.some((name) => name.includes('/*'))
  ) {
    note = 'com_ui_events_private_organization';
  } else if (error == null && f.needsRepository) {
    note = 'com_ui_trigger_repo_required';
  } else if (error == null && f.allRepositories) {
    note = 'com_ui_trigger_repo_all';
  }
  const describedBy =
    [error && `${id}-error`, note && `${id}-note`].filter(Boolean).join(' ') || undefined;
  return (
    <div data-agent-field={agentField ? '' : undefined} className="flex flex-col gap-1.5">
      <Label htmlFor={id} variant="secondary">
        <span className={page ? fieldLabel : undefined}>
          {localize('com_ui_events_filter_repositories')}
        </span>
      </Label>
      <Input
        disabled={disabled}
        id={id}
        value={f.repoText}
        placeholder={localize(
          names.length ? 'com_ui_trigger_another' : 'com_ui_trigger_repository',
        )}
        aria-invalid={error != null || undefined}
        aria-describedby={describedBy}
        onChange={(event) => f.setRepoText(event.target.value)}
        onBlur={f.checkRepos}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            event.preventDefault();
            f.commitRepos();
          }
        }}
        onPaste={(event) => {
          const text = event.clipboardData.getData('text');
          if (!text) return;
          event.preventDefault();
          const input = event.currentTarget;
          const start = input.selectionStart ?? f.repoText.length;
          const end = input.selectionEnd ?? f.repoText.length;
          const combined = f.repoText.slice(0, start) + text + f.repoText.slice(end);
          f.commitRepos(combined);
        }}
      />
      {error && (
        <p id={`${id}-error`} role="alert" className="text-text-destructive text-xs">
          {localize(error)}
        </p>
      )}
      {names.length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-x-2 gap-y-3">
          {names.map((name, index) => (
            <Button
              key={`${name}-${index}`}
              type="button"
              variant="outline"
              size="xs"
              shape="round"
              className="relative h-auto min-h-8! max-w-full whitespace-normal max-md:after:absolute max-md:after:inset-x-0 max-md:after:-inset-y-1.5"
              disabled={disabled}
              aria-label={disabled ? name : localize('com_ui_trigger_remove', { 0: name })}
              onClick={() => f.removeRepo(index)}
            >
              <span className="wrap-anywhere">{name}</span>
              {!disabled && <X aria-hidden="true" className="size-3 shrink-0" />}
            </Button>
          ))}
        </div>
      )}
      {note && (
        <span id={`${id}-note`} className="text-text-secondary text-xs">
          {localize(note)}
        </span>
      )}
    </div>
  );
}

function IssueNotice({
  title,
  issue,
  connection,
  disabled,
}: {
  title?: string;
  issue: Issue;
  connection: string;
  disabled: boolean;
}) {
  const localize = useLocalize();
  const signIn = useIntegrationSignIn();
  const access = useEventSetupAccess(!disabled && !!issue.held);
  const { mark } = useEventSetupMutations();
  const notify = useNotify();
  let action: ReactNode = null;
  let message: string | undefined;
  let status: string | undefined;
  if (!disabled && issue.account) {
    action = <Reconnect account={issue.account} features={issue.features ?? []} signIn={signIn} />;
    if (signIn.error) message = signInErrorText(localize, signIn.error, issue.account);
    else if (signIn.waiting) status = localize('com_ui_github_waiting');
  } else if (!disabled && issue.held && !access.isError && access.data?.manage) {
    action = (
      <Button
        type="button"
        variant="alert-action"
        size="bare"
        disabled={mark.isLoading}
        onClick={() =>
          mark.mutate(
            { id: connection, status: 'active' },
            { onSuccess: () => notify.success('com_ui_github_updated') },
          )
        }
      >
        {localize('com_ui_events_connection_resume')}
      </Button>
    );
    if (mark.isError) message = localize(setupErrorLabel(mark.error));
  }
  return (
    <Notice title={title} text={issue.text} action={action} message={message} status={status} />
  );
}

export default function Trigger({
  id,
  f,
  disabled,
  connections,
}: Props & { connections: readonly ConnectionChoice[] }) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const issues = useConnectionIssues(connections, f.connection);
  const issue = issues.get(f.connection);
  const [open, setOpen] = useState(false);
  const [expanded, setFilters] = useState(f.hasFilters);
  const filters = f.hasConditionsError || expanded;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { connectionItems, connection, setConnection, isNew, provider } = f;
  const empty = connectionItems.length === 0;
  const removed = f.replacing && empty;
  const replaceable = removed && provider === 'github' && !disabled;
  const access = useEventSetupAccess(open || replaceable);
  const allowed = access.data?.use || access.data?.read || access.data?.manage;
  const setup = useEventSetupConnections(replaceable && !!allowed);
  const accessFailure = useQueryFailure(access, provider);
  const setupFailure = useQueryFailure(setup, provider);
  const failure = joinFailures(
    open || replaceable ? accessFailure : null,
    replaceable && allowed ? setupFailure : null,
  );
  useEffect(() => {
    const one = connectionItems[0];
    if (isNew && !connection && one && connectionItems.length === 1 && !disabled) {
      setConnection(one.value);
      setOpen(false);
    }
  }, [isNew, connection, setConnection, connectionItems, disabled]);

  const connect = !disabled && (
    <Button
      ref={triggerRef}
      className="ms-auto max-w-full whitespace-normal"
      type="button"
      variant={removed ? 'alert-action' : 'submit'}
      size={removed ? 'bare' : undefined}
      disabled={open && access.isFetching}
      onClick={() => {
        setOpen(true);
        if (access.isError) void access.refetch();
      }}
    >
      {!removed && <ProviderIcon provider={provider} />}
      {localize('com_ui_pr_account_connect_aria', { 0: localize(sourceLabels[provider]) })}
    </Button>
  );
  const dialog = { open, triggerRef, onOpenChange: setOpen };
  return (
    <div className="flex flex-col gap-3">
      {issue && (
        <IssueNotice
          key={connection}
          title={!isNew && !f.replacing && connections.length === 1 ? f.choice?.account : undefined}
          issue={issue}
          connection={connection}
          disabled={disabled}
        />
      )}
      {removed && (
        <Alert variant="warning" className="@container">
          <div className="flex flex-wrap items-center justify-between gap-2 @max-[10rem]:block">
            {localize('com_ui_events_connection_gone')}
            {replaceable && allowed && setup.data?.tokens && (
              <div className={recovery}>{connect}</div>
            )}
          </div>
        </Alert>
      )}
      {!issue && empty && isNew && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className={fieldLabel}>{localize('com_nav_setting_account')}</span>
          {connect}
        </div>
      )}
      {open && access.data && !allowed && (
        <Alert variant="warning">{localize('com_ui_no_read_access')}</Alert>
      )}
      {failure && (
        <LoadError beside failure={failure} title={localize('com_ui_events_connections_error')} />
      )}
      {open &&
        access.data &&
        allowed &&
        (provider === 'webhook' ? (
          <Webhooks {...dialog} access={access.data} viewerId={user?.id} />
        ) : (
          <Detail {...dialog} access={access.data} provider={provider} pull={false} />
        ))}
      <fieldset className="contents" disabled={disabled}>
        {!removed &&
          (f.replacing ||
            (isNew && !empty) ||
            (!isNew && (!f.choice || connections.length > 1))) && (
            <EventConnectionField id={id} f={f} page fault={!!issue} />
          )}
        {f.hasRepoField && <Repositories id={id + '-repositories'} f={f} disabled={disabled} />}
        <EventTypeField f={f} disabled={disabled} page />
      </fieldset>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="self-start"
        disabled={f.hasConditionsError}
        aria-expanded={filters}
        onClick={() => setFilters(!filters)}
      >
        <ListFilter aria-hidden="true" className="size-4" />
        {localize('com_files_filters')}
      </Button>
      {filters && (
        <fieldset className="min-w-0" disabled={disabled}>
          <EventConditionsFields id={id} f={f} page />
        </fieldset>
      )}
    </div>
  );
}

export function Results({ id, f, disabled }: Props) {
  const localize = useLocalize();
  if (!f.group || !f.groups || (f.current?.madeBy === 'agent' && f.group.only)) return null;
  return (
    <ControlCombobox
      selectedValue={f.group.by}
      displayValue={localize(groupWords(f.group.by, f.provider).summary)}
      items={f.groups.map((value) => ({
        value,
        label: localize(groupWords(value, f.provider).summary),
      }))}
      setValue={(value) => {
        const next = f.groups?.find((key) => key === value);
        if (next && !disabled) f.setBy(next);
      }}
      ariaLabel={localize('com_ui_automations_delivery')}
      selectId={id + '-delivery'}
      isCollapsed={false}
      showCarat={true}
      portal={true}
      matchTriggerWidth={true}
      variant="field"
    />
  );
}
