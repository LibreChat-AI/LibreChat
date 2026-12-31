import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import {
  needsAllowHttp,
  isCodeWorkerShell,
  createComputerSetupCommand,
  createCodeWorkerSetupCommand,
} from 'librechat-data-provider';
import {
  cn,
  Button,
  Chip,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  disclosureChevronVariants,
  ErrorCard,
  Input,
  Dropdown,
  Label,
  OGDialog,
  OGDialogTitle,
  OGDialogHeader,
  OGDialogFooter,
  OGDialogContent,
  OGDialogTemplate,
  OGDialogTrigger,
  Spinner,
  useToastContext,
} from '@librechat/client';
import type {
  CodeEnvironmentPermissionDecision,
  TCodeEnvironmentSummary,
  CodeWorkerShell,
} from 'librechat-data-provider';
import type { CodeEnvironmentPairingResponse } from '~/data-provider/CodeEnvironments';
import {
  useCodeEnvironmentsQuery,
  useCodeEnvironmentStatusQuery,
  useDeleteCodeEnvironmentMutation,
  usePairCodeEnvironmentMutation,
  useUpdateCodeEnvironmentSettingsMutation,
} from '~/data-provider';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import { useLocalize } from '~/hooks';
import Row from './Row';

const statusPresentation = {
  offline: { label: 'com_ui_code_environment_status_offline', tone: 'error' },
  starting: { label: 'com_ui_code_environment_status_starting', tone: 'warning' },
  ready: { label: 'com_ui_code_environment_status_ready', tone: 'success' },
} as const;

function EnvironmentStatus({ environmentId }: { environmentId: string }) {
  const localize = useLocalize();
  const query = useCodeEnvironmentStatusQuery(environmentId);
  if (query.isLoading) {
    return (
      <Chip tone="neutral">
        <Spinner className="size-3" />
        {localize('com_ui_code_environment_status_checking')}
      </Chip>
    );
  }
  if (query.isError || query.data == null) {
    return <Chip tone="warning">{localize('com_ui_code_environment_status_unavailable')}</Chip>;
  }
  const presentation = statusPresentation[query.data.status];
  return (
    <div className="flex min-w-0 flex-col items-end gap-1">
      <Chip tone={presentation.tone}>{localize(presentation.label)}</Chip>
      {query.data.sandboxProfile != null && (
        <span className="text-text-tertiary max-w-48 truncate text-xs">
          {[query.data.sandboxProfile, ...(query.data.runtimes ?? [])].join(' · ')}
        </span>
      )}
    </div>
  );
}

function CommandBlock({ command }: { command: string }) {
  const { showToast } = useToastContext();
  const localize = useLocalize();
  return (
    <>
      <pre className="bg-surface-tertiary text-text-primary overflow-x-auto rounded-md p-3 text-xs break-all whitespace-pre-wrap">
        {command}
      </pre>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="self-start"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(command);
            showToast({ message: localize('com_ui_copied_to_clipboard'), status: 'success' });
          } catch {
            showToast({ message: localize('com_ui_copy_failed'), status: 'error' });
          }
        }}
      >
        {localize('com_ui_copy_to_clipboard')}
      </Button>
    </>
  );
}

function WorkerCommand({ pairing }: { pairing: CodeEnvironmentPairingResponse['pairing'] }) {
  const localize = useLocalize();
  const [shell, setShell] = useState<CodeWorkerShell>('posix');
  const command = createCodeWorkerSetupCommand(pairing, shell, {
    allowWorkspaceWrites: true,
    allowWorkspaceCommands: true,
  });
  return (
    <div className="border-border-medium bg-surface-secondary flex flex-col gap-2 rounded-lg border p-3">
      <div className="flex items-center justify-between gap-3">
        <p className="text-text-primary text-sm font-medium">
          {localize('com_ui_code_environment_pairing_ready')}
        </p>
        <Dropdown
          value={shell}
          options={[
            { value: 'posix', label: localize('com_ui_code_environment_shell_posix') },
            { value: 'powershell', label: localize('com_ui_code_environment_shell_powershell') },
          ]}
          onChange={(value) => {
            if (isCodeWorkerShell(value)) {
              setShell(value);
            }
          }}
          ariaLabel={localize('com_ui_code_environment_shell')}
          testId="code-environment-shell"
          className="shrink-0"
          minWidth="12rem"
        />
      </div>
      <p className="text-text-secondary text-xs">
        {localize('com_ui_code_environment_pairing_description')}
      </p>
      {needsAllowHttp(pairing.endpoint) && (
        <p className="text-text-secondary text-xs">
          {localize('com_ui_code_environment_pairing_http')}
        </p>
      )}
      <CommandBlock command={command} />
    </div>
  );
}

/** Installs the worker and starts setup, which this user then approves in the browser. */
function ConnectComputer({ instance }: { instance: string }) {
  const localize = useLocalize();
  return (
    <div className="border-border-medium bg-surface-secondary flex flex-col gap-2 rounded-lg border p-3">
      <p className="text-text-primary text-sm font-medium">
        {localize('com_ui_code_environment_connect')}
      </p>
      <p className="text-text-secondary text-xs">
        {localize('com_ui_code_environment_connect_description')}
      </p>
      <CommandBlock command={createComputerSetupCommand(instance)} />
      <p className="text-text-secondary text-xs">
        {localize('com_ui_code_environment_connect_bun', { 0: 'bun add -g @librechat/code' })}
      </p>
    </div>
  );
}

const permissionLabels = {
  allow: 'com_ui_code_environment_permission_allow',
  ask: 'com_ui_code_environment_permission_ask',
  deny: 'com_ui_code_environment_permission_deny',
} as const;

function effectivePermission(
  field: NonNullable<
    NonNullable<NonNullable<TCodeEnvironmentSummary['configSchema']>['permissions']>['fileWrite']
  >,
  configured: CodeEnvironmentPermissionDecision | undefined,
): CodeEnvironmentPermissionDecision {
  return configured != null && field.allowed.includes(configured) ? configured : field.default;
}

function EnvironmentPermissions({ environment }: { environment: TCodeEnvironmentSummary }) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const updateMutation = useUpdateCodeEnvironmentSettingsMutation();
  const idPrefix = useId();
  const fields = environment.configSchema?.permissions;
  if (fields == null || !environment.canEdit) return null;

  const updatePermission = (
    category: 'fileWrite' | 'commandExecution',
    value: CodeEnvironmentPermissionDecision,
  ) => {
    updateMutation.mutate(
      { id: environment.id, settings: { permissions: { [category]: value } } },
      {
        onSuccess: () =>
          showToast({
            message: localize('com_ui_code_environment_permissions_saved'),
            status: 'success',
          }),
        onError: () =>
          showToast({
            message: localize('com_ui_code_environment_permissions_error'),
            status: 'error',
          }),
      },
    );
  };

  const controls = [
    {
      category: 'fileWrite' as const,
      label: 'com_ui_code_environment_file_write' as const,
      field: fields.fileWrite,
    },
    {
      category: 'commandExecution' as const,
      label: 'com_ui_code_environment_command_execution' as const,
      field: fields.commandExecution,
    },
  ].filter((control) => control.field != null);

  return (
    <div className="flex flex-col">
      {controls.map(({ category, label, field }) => {
        if (field == null) return null;
        const value = effectivePermission(field, environment.settings?.permissions?.[category]);
        return (
          <Row key={category} id={`${idPrefix}-${category}`} label={localize(label)}>
            <Dropdown
              value={value}
              options={field.allowed.map((decision) => ({
                value: decision,
                label: localize(permissionLabels[decision]),
              }))}
              disabled={updateMutation.isLoading}
              onChange={(decision) =>
                updatePermission(category, decision as CodeEnvironmentPermissionDecision)
              }
              aria-labelledby={`${idPrefix}-${category}`}
              testId={`code-environment-${category}`}
              minWidth="12rem"
            />
          </Row>
        );
      })}
    </div>
  );
}

/** The Code environments dialog body: pairing a new environment and the paired list. */
export function CodeEnvironmentsManager() {
  const localize = useLocalize();
  const nameId = useId();
  const planeId = useId();
  const { showToast } = useToastContext();
  /** A computer is approved in another tab, so the list looks for it while this one is open. */
  const query = useCodeEnvironmentsQuery(true, {
    refetchInterval: (data) => (data?.setupInstance == null ? false : 5_000),
  });
  const loadFailure = useQueryFailure(query);
  const pairMutation = usePairCodeEnvironmentMutation();
  const deleteMutation = useDeleteCodeEnvironmentMutation();
  const [name, setName] = useState('');
  const [controlPlaneId, setControlPlaneId] = useState('');
  const [pairing, setPairing] = useState<CodeEnvironmentPairingResponse['pairing']>();
  const [showPairing, setShowPairing] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [managingId, setManagingId] = useState<string | null>(null);
  const manageTriggerRef = useRef<HTMLButtonElement | null>(null);
  const mountedRef = useRef(true);
  const pairButtonRef = useRef<HTMLButtonElement>(null);
  const restorePairFocusRef = useRef(false);
  const removeConfirmRef = useRef<HTMLButtonElement>(null);
  const restoreRemoveFocusRef = useRef(false);
  const controlPlanes = query.data?.controlPlanes ?? [];
  const selectedControlPlane = controlPlaneId || controlPlanes[0]?.id || '';

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!pairMutation.isLoading && restorePairFocusRef.current) {
      restorePairFocusRef.current = false;
      if (document.activeElement == null || document.activeElement === document.body) {
        pairButtonRef.current?.focus();
      }
    }
  }, [pairMutation.isLoading]);

  useEffect(() => {
    if (removingId == null) {
      restoreRemoveFocusRef.current = false;
      return;
    }
    if (!deleteMutation.isLoading && restoreRemoveFocusRef.current) {
      restoreRemoveFocusRef.current = false;
      removeConfirmRef.current?.focus();
    }
  }, [deleteMutation.isLoading, removingId]);

  useEffect(() => {
    if (pairing == null) return;
    const remaining = Date.parse(pairing.expiresAt) - Date.now();
    const delay = Number.isFinite(remaining) ? Math.max(0, remaining) : 0;
    const timeout = window.setTimeout(() => setPairing(undefined), delay);
    return () => window.clearTimeout(timeout);
  }, [pairing]);

  const pair = () => {
    const trimmedName = name.trim();
    if (!trimmedName || !selectedControlPlane || pairMutation.isLoading) return;
    restorePairFocusRef.current = document.activeElement === pairButtonRef.current;
    pairMutation.mutate(
      { name: trimmedName, controlPlaneId: selectedControlPlane },
      {
        onSuccess: (result) => {
          restorePairFocusRef.current = false;
          if (mountedRef.current) {
            setName('');
            setPairing(result.pairing);
          }
          showToast({
            message: localize('com_ui_code_environment_pairing_created'),
            status: 'success',
          });
        },
        onError: () =>
          showToast({
            message: localize('com_ui_code_environment_pairing_error'),
            status: 'error',
          }),
      },
    );
  };

  const handleRemoveOpenChange = (environmentId: string, nextOpen: boolean) => {
    if (deleteMutation.isLoading) {
      return;
    }
    setRemovingId(nextOpen ? environmentId : null);
  };

  const confirmRemove = (environmentId: string) => {
    if (deleteMutation.isLoading) {
      return;
    }
    restoreRemoveFocusRef.current = false;
    deleteMutation.mutate(environmentId, {
      onSuccess: () => {
        if (mountedRef.current) {
          setRemovingId(null);
          setManagingId(null);
        }
        showToast({
          message: localize('com_ui_code_environment_removed'),
          status: 'success',
        });
      },
      onError: () => {
        restoreRemoveFocusRef.current = true;
        showToast({
          message: localize('com_ui_code_environment_remove_error'),
          status: 'error',
        });
        if (mountedRef.current && removeConfirmRef.current && !removeConfirmRef.current.disabled) {
          restoreRemoveFocusRef.current = false;
          removeConfirmRef.current.focus();
        }
      },
    });
  };

  const pairLabel = localize('com_ui_code_environment_pair');
  const deleteLabel = localize('com_ui_delete');

  let pairingControls: JSX.Element | null = null;
  if (query.isLoading && loadFailure == null) {
    pairingControls = (
      <div role="status" className="text-text-secondary flex items-center gap-2 text-sm">
        <Spinner />
        {localize('com_ui_loading')}
      </div>
    );
  } else if (controlPlanes.length > 0) {
    pairingControls = (
      <form
        className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end"
        onSubmit={(event) => {
          event.preventDefault();
          pair();
        }}
      >
        <div className="flex min-w-0 flex-col gap-1.5">
          <Label htmlFor={nameId}>{localize('com_ui_name')}</Label>
          <Input
            id={nameId}
            value={name}
            maxLength={100}
            placeholder={localize('com_ui_code_environment_name_placeholder')}
            onChange={(event) => setName(event.target.value)}
          />
        </div>
        <div className="flex min-w-0 flex-col gap-1.5">
          <div id={planeId} className="text-text-primary text-sm font-medium">
            {localize('com_ui_code_environment_control_plane')}
          </div>
          <Dropdown
            value={selectedControlPlane}
            options={controlPlanes.map((controlPlane) => ({
              value: controlPlane.id,
              label: controlPlane.name,
            }))}
            onChange={setControlPlaneId}
            aria-labelledby={planeId}
            testId="code-environment-control-plane"
            variant="field"
            minWidth="12rem"
          />
        </div>
        <Button
          ref={pairButtonRef}
          type="submit"
          disabled={!name.trim() || pairMutation.isLoading}
          aria-busy={pairMutation.isLoading || undefined}
          aria-label={pairLabel}
        >
          <span className="inline-grid place-items-center">
            <span
              aria-hidden={pairMutation.isLoading || undefined}
              className={cn('col-start-1 row-start-1', pairMutation.isLoading && 'opacity-0')}
            >
              {pairLabel}
            </span>
            {pairMutation.isLoading && (
              <Spinner size={16} className="col-start-1 row-start-1 size-4" />
            )}
          </span>
        </Button>
      </form>
    );
  } else if (query.data != null) {
    pairingControls = (
      <p className="text-text-secondary text-sm">
        {localize('com_ui_code_environment_unavailable')}
      </p>
    );
  }

  const setupInstance = query.data?.setupInstance;
  if (setupInstance != null && controlPlanes.length > 0) {
    pairingControls = (
      <>
        <ConnectComputer instance={setupInstance} />
        <Collapsible open={showPairing} onOpenChange={setShowPairing}>
          <CollapsibleTrigger appearance="disclosure" className="flex items-center">
            <ChevronDown
              className={disclosureChevronVariants({ expanded: showPairing, className: 'size-4' })}
              aria-hidden="true"
            />
            <span className="text-text-primary text-sm font-medium">
              {localize('com_ui_code_environment_use_pairing_code')}
            </span>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="pt-3">{pairingControls}</div>
          </CollapsibleContent>
        </Collapsible>
      </>
    );
  }

  const environments = query.data?.environments ?? [];
  const managed = environments.find((environment) => environment.id === managingId);
  const isRemoveOpen = managed != null && removingId === managed.id;
  const isDeleting = deleteMutation.isLoading && isRemoveOpen;

  return (
    <div className="flex w-full flex-col gap-4">
      {loadFailure != null && (
        <ErrorCard
          message={localize('com_ui_code_environment_load_error')}
          manualRetryFailed={loadFailure.manualRetryFailed}
          action={retryAction(loadFailure, localize('com_ui_retry'))}
        />
      )}
      {pairingControls}

      {pairing != null && <WorkerCommand pairing={pairing} />}

      {environments.length > 0 && (
        <div className="flex flex-col">
          {environments.map((environment) => (
            <Row
              key={environment.id}
              label={environment.name}
              description={<span className="block truncate">{environment.id}</span>}
            >
              <EnvironmentStatus environmentId={environment.id} />
              {(environment.canDelete || environment.canEdit) && (
                <Button
                  type="button"
                  variant="outline"
                  onClick={(event) => {
                    manageTriggerRef.current = event.currentTarget;
                    setManagingId(environment.id);
                  }}
                  aria-label={localize('com_ui_manage_var', { 0: environment.name })}
                >
                  {localize('com_ui_manage')}
                </Button>
              )}
            </Row>
          ))}
        </div>
      )}

      <OGDialog
        open={managed != null}
        triggerRef={manageTriggerRef}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !deleteMutation.isLoading) {
            setManagingId(null);
          }
        }}
      >
        {managed != null && (
          <OGDialogContent className="w-11/12 max-w-md" showCloseButton>
            <OGDialogHeader className="min-w-0 pe-8">
              <OGDialogTitle className="truncate">{managed.name}</OGDialogTitle>
            </OGDialogHeader>
            <EnvironmentPermissions environment={managed} />
            {managed.canDelete && (
              <OGDialogFooter className="pt-2">
                <OGDialog
                  open={isRemoveOpen}
                  onOpenChange={(nextOpen) => handleRemoveOpenChange(managed.id, nextOpen)}
                >
                  <OGDialogTrigger asChild>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={deleteMutation.isLoading}
                      aria-label={localize('com_ui_delete_var', { 0: managed.name })}
                    >
                      {deleteLabel}
                    </Button>
                  </OGDialogTrigger>
                  <OGDialogTemplate
                    className="max-w-md grid-cols-1"
                    footerClassName="sm:flex-wrap"
                    showCloseButton={false}
                    cancelDisabled={isDeleting}
                    onEscapeKeyDown={(event) => {
                      if (isDeleting) {
                        event.preventDefault();
                      }
                    }}
                    onInteractOutside={(event) => {
                      if (isDeleting) {
                        event.preventDefault();
                      }
                    }}
                    title={localize('com_ui_code_environment_remove_title')}
                    main={
                      <p className="text-text-secondary text-sm">
                        {localize('com_ui_code_environment_remove_description')}
                      </p>
                    }
                    selection={
                      <Button
                        ref={removeConfirmRef}
                        type="button"
                        variant="destructive"
                        onClick={() => confirmRemove(managed.id)}
                        disabled={isDeleting}
                        aria-busy={isDeleting || undefined}
                        aria-label={deleteLabel}
                      >
                        <span className="inline-grid place-items-center">
                          <span
                            aria-hidden={isDeleting || undefined}
                            className={cn('col-start-1 row-start-1', isDeleting && 'opacity-0')}
                          >
                            {deleteLabel}
                          </span>
                          {isDeleting && (
                            <Spinner size={16} className="col-start-1 row-start-1 size-4" />
                          )}
                        </span>
                      </Button>
                    }
                  />
                </OGDialog>
              </OGDialogFooter>
            )}
          </OGDialogContent>
        )}
      </OGDialog>
    </div>
  );
}

/** The Code environments row: how many are paired, and the dialog that manages them. */
export default function CodeEnvironments() {
  const localize = useLocalize();
  const query = useCodeEnvironmentsQuery();
  const count = query.data?.environments?.length ?? 0;

  return (
    <Row
      id="code-environments-label"
      label={localize('com_ui_code_environments')}
      info={localize('com_ui_code_environments_description')}
      description={
        count > 0 ? localize('com_ui_code_environments_connected', { 0: count }) : undefined
      }
    >
      <OGDialog>
        <OGDialogTrigger asChild>
          <Button variant="outline" aria-labelledby="code-environments-label">
            {localize('com_ui_manage')}
          </Button>
        </OGDialogTrigger>
        <OGDialogContent className="w-11/12 max-w-2xl" showCloseButton>
          <OGDialogHeader>
            <OGDialogTitle>{localize('com_ui_code_environments')}</OGDialogTitle>
          </OGDialogHeader>
          <CodeEnvironmentsManager />
        </OGDialogContent>
      </OGDialog>
    </Row>
  );
}
