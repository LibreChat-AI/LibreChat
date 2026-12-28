import { useState, useEffect, useRef } from 'react';
import { isAxiosError } from 'axios';
import { apiBaseUrl } from 'librechat-data-provider';
import {
  Button,
  CustomIcon,
  Dropdown,
  Input,
  Label,
  labelVariants,
  OGDialogFooter,
  SecretInput,
  Spinner,
  Skeleton,
  Switch,
  useToastContext,
} from '@librechat/client';
import type { TLangfuseConnectionStatus } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { TranslationKeys } from '~/hooks';
import {
  useGetStartupConfig,
  useGetLangfuseConnectionQuery,
  useUpdateLangfuseConnectionMutation,
  useTestLangfuseConnectionMutation,
  useUpdateLangfusePromptSyncMutation,
  useSyncLangfusePromptsMutation,
} from '~/data-provider';
import { getMCPStatusColor } from '~/components/MCP/mcpServerUtils';
import ConnectionTile from '~/components/Channels/ConnectionTile';
import LangfusePromptsDialog from './LangfusePromptsDialog';
import useNotify from '~/components/Channels/useNotify';
import Row from '~/components/Nav/Settings/Row';
import { getPromptErrorMessage } from '~/utils';
import { ErrorCard } from '~/components/ui';
import { useLocalize } from '~/hooks';

type ConnectionTestState = 'idle' | 'unverified' | 'checking' | 'connected' | 'failed';

function getStoredConnectionTestKey(status?: TLangfuseConnectionStatus): string | undefined {
  if (status?.configured !== true || !status.destination || !status.publicKey) {
    return undefined;
  }

  return [status.destination, status.publicKey, status.updatedAt].join('\u0000');
}

function getConnectionStatusLabelKey(state: ConnectionTestState): TranslationKeys {
  switch (state) {
    case 'checking':
      return 'com_ui_langfuse_status_checking';
    case 'connected':
      return 'com_ui_langfuse_status_connected';
    case 'failed':
      return 'com_ui_langfuse_status_failed';
    case 'unverified':
      return 'com_ui_langfuse_status_not_verified';
    case 'idle':
    default:
      return 'com_ui_langfuse_status_not_configured';
  }
}

/** The server answers these before it writes anything, so a stored connection still stands,
 *  except the 400 below: a failed reactivation is reported after the write. */
const REFUSED_STATUSES: ReadonlySet<number | undefined> = new Set([400, 403, 404, 502]);

function getSaveErrorKey(error: unknown, stored: boolean): TranslationKeys {
  const response = isAxiosError<{ code?: string }>(error) ? error.response : undefined;
  const refused =
    REFUSED_STATUSES.has(response?.status) && response?.data?.code !== 'CONFIG_OVERRIDE_INVALID';
  return stored && refused ? 'com_ui_langfuse_save_error_kept' : 'com_ui_langfuse_save_error';
}

export type ConnectionCheck = {
  key: string;
  state: 'failed' | 'connected';
};

export function getListStatus(
  status: TLangfuseConnectionStatus | undefined,
  check: ConnectionCheck | undefined,
  loading: boolean,
  failed: boolean,
): ConnectionTestState {
  if (loading) return 'checking';
  if (failed) return 'failed';
  const key = getStoredConnectionTestKey(status);
  if (!key) return 'idle';
  if (!status?.destinations?.some((item) => item.key === status.destination)) return 'failed';
  return check?.key === key ? check.state : 'unverified';
}

const states = {
  connected: 'connected',
  failed: 'error',
  idle: 'disconnected',
  unverified: 'disconnected',
  checking: 'connecting',
} as const;

export function LangfuseTile({
  state,
  announce = false,
}: {
  state?: ConnectionTestState;
  announce?: boolean;
}) {
  const localize = useLocalize();
  return (
    <ConnectionTile
      color={state && getMCPStatusColor({ connectionState: states[state], requiresOAuth: false })}
      label={announce && state ? localize(getConnectionStatusLabelKey(state)) : undefined}
    >
      <CustomIcon
        src={`${apiBaseUrl()}/assets/langfuse-icon-monochrome.svg`}
        monochrome={true}
        className="size-7 shrink-0"
      />
    </ConnectionTile>
  );
}

function getDisplayPublicKey(publicKey: string): string {
  const trimmedPublicKey = publicKey.trim();
  if (trimmedPublicKey.length <= 12) {
    return trimmedPublicKey;
  }

  return `${trimmedPublicKey.slice(0, 6)}...${trimmedPublicKey.slice(-4)}`;
}

export default function LangfuseConnection({
  onCheck,
  renderHeader,
}: {
  renderHeader?: (state: ConnectionTestState) => ReactNode;
  onCheck?: (check: ConnectionCheck | undefined) => void;
}) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const notify = useNotify();
  const { data: startupConfig } = useGetStartupConfig();
  // The server's `POST /prompts/sync` route requires `manage:prompts` in addition to the
  // `langfuse` config capability that gates this dialog, so an admin can see the
  // connection without being able to run the sync.
  const canManagePrompts = startupConfig?.langfusePromptManageAccess === true;
  const {
    data: status,
    isLoading: isConnectionLoading,
    isError: isConnectionError,
    isFetching: isConnectionFetching,
    refetch: refetchConnection,
  } = useGetLangfuseConnectionQuery();
  const updateMutation = useUpdateLangfuseConnectionMutation();
  const testMutation = useTestLangfuseConnectionMutation();
  const promptSyncMutation = useUpdateLangfusePromptSyncMutation();
  const syncPromptsMutation = useSyncLangfusePromptsMutation();

  const [connectionStatus, setConnectionStatus] = useState<TLangfuseConnectionStatus>();
  const [destination, setDestination] = useState('');
  const [publicKey, setPublicKey] = useState('');
  const [secretKey, setSecretKey] = useState('');
  const [isEditingPublicKey, setIsEditingPublicKey] = useState(false);
  const [isEditingSecretKey, setIsEditingSecretKey] = useState(false);
  const [connectionTestState, setConnectionTestState] = useState<ConnectionTestState>('idle');
  const [promptSyncError, setPromptSyncError] = useState(false);
  const [isPromptsDialogOpen, setIsPromptsDialogOpen] = useState(false);
  const autoTestedConnectionRef = useRef<string>();
  const connectionTestRequestRef = useRef(0);
  const publicKeyInputRef = useRef<HTMLInputElement>(null);
  const secretKeyInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (isEditingPublicKey) {
      publicKeyInputRef.current?.focus();
    }
  }, [isEditingPublicKey]);

  useEffect(() => {
    if (isEditingSecretKey) {
      secretKeyInputRef.current?.focus();
    }
  }, [isEditingSecretKey]);

  useEffect(() => {
    if (!status) {
      return;
    }
    setConnectionStatus(status);
  }, [status]);

  // Scoped to the two fields this syncs, not the whole `connectionStatus` object,
  // so an unrelated update (e.g. toggling prompt sync) cannot reset unsaved edits
  // to the destination or public key.
  useEffect(() => {
    setDestination(connectionStatus?.destination ?? '');
    setPublicKey(connectionStatus?.publicKey ?? '');
  }, [connectionStatus?.destination, connectionStatus?.publicKey]);

  const connectionAvailable = connectionStatus?.connectionAvailable !== false;
  const secretConfigured = connectionStatus?.configured === true;
  const destinations = connectionStatus?.destinations ?? [];
  const connectionDestinationAvailable = destinations.some(
    ({ key }) => key === connectionStatus?.destination,
  );
  const storedDestinationUnavailable =
    secretConfigured && Boolean(connectionStatus?.destination) && !connectionDestinationAvailable;
  const destinationOptions = [
    ...(storedDestinationUnavailable && connectionStatus?.destination
      ? [
          {
            value: connectionStatus.destination,
            label: `${connectionStatus.destination} - ${localize(
              'com_ui_langfuse_destination_unavailable',
            )}`,
          },
        ]
      : []),
    ...destinations.map(({ key, baseUrl }) => ({
      value: key,
      label: `${key} - ${baseUrl}`,
    })),
  ];
  const trimmedPublicKey = publicKey.trim();
  const trimmedSecretKey = secretKey.trim();
  const publicKeyInputVisible = !secretConfigured || isEditingPublicKey;
  const secretInputVisible = !secretConfigured || isEditingSecretKey;
  const displayPublicKey = getDisplayPublicKey(publicKey);
  const connectionCredentialsChanged =
    destination !== (connectionStatus?.destination ?? '') ||
    trimmedPublicKey !== (connectionStatus?.publicKey ?? '');
  const hasUnsavedChanges = connectionCredentialsChanged || trimmedSecretKey !== '';
  const isEditing =
    !secretConfigured || isEditingPublicKey || isEditingSecretKey || hasUnsavedChanges;
  const canSubmit =
    destination !== '' &&
    trimmedPublicKey !== '' &&
    ((!connectionCredentialsChanged && secretConfigured) || trimmedSecretKey !== '');
  const isSavingStatus = updateMutation.isLoading || promptSyncMutation.isLoading;
  const busy = testMutation.isLoading || isSavingStatus || syncPromptsMutation.isLoading;

  useEffect(() => {
    const storedConnectionTestKey = getStoredConnectionTestKey(connectionStatus);
    if (!connectionStatus || !connectionAvailable || updateMutation.isLoading) {
      return;
    }
    if (!storedConnectionTestKey) {
      autoTestedConnectionRef.current = undefined;
      return;
    }

    if (!connectionStatus.destinations?.some(({ key }) => key === connectionStatus.destination)) {
      connectionTestRequestRef.current += 1;
      setConnectionTestState('failed');
      autoTestedConnectionRef.current = undefined;
      return;
    }

    if (autoTestedConnectionRef.current === storedConnectionTestKey) {
      return;
    }

    autoTestedConnectionRef.current = storedConnectionTestKey;
    const requestId = ++connectionTestRequestRef.current;
    setConnectionTestState('checking');
    onCheck?.(undefined);
    const finish = (state: ConnectionCheck['state']) => {
      if (requestId !== connectionTestRequestRef.current) return;
      setConnectionTestState(state);
      onCheck?.({ key: storedConnectionTestKey, state });
    };
    testMutation.mutate(
      {
        destination: connectionStatus.destination ?? '',
        publicKey: connectionStatus.publicKey ?? '',
      },
      {
        onSuccess: (result) => finish(result.success ? 'connected' : 'failed'),
        onError: () => finish('failed'),
      },
    );
  }, [connectionStatus, connectionAvailable, testMutation, updateMutation.isLoading, onCheck]);

  const handleSave = () => {
    const payload = {
      enabled: !secretConfigured || connectionStatus?.enabled === true,
      destination,
      publicKey: trimmedPublicKey,
      ...(trimmedSecretKey ? { secretKey: trimmedSecretKey } : {}),
    };

    connectionTestRequestRef.current += 1;
    updateMutation.mutate(payload, {
      onSuccess: (nextStatus) => {
        // Even a secret-only rotation needs a fresh check of the stored credentials.
        autoTestedConnectionRef.current = undefined;
        setConnectionStatus(nextStatus);
        setConnectionTestState('checking');
        setSecretKey('');
        setIsEditingPublicKey(false);
        setIsEditingSecretKey(false);
        showToast({ message: localize('com_ui_langfuse_saved'), status: 'success' });
      },
      onError: (error) => {
        setConnectionTestState('failed');
        notify.error(getSaveErrorKey(error, secretConfigured));
      },
    });
  };

  const handleEnabledChange = () => {
    if (!secretConfigured || !connectionStatus?.destination || !connectionStatus.publicKey) {
      return;
    }

    const nextEnabled = connectionStatus.enabled !== true;
    const requestId = ++connectionTestRequestRef.current;
    const saveEnabledState = () => {
      updateMutation.mutate(
        {
          enabled: nextEnabled,
          destination: connectionStatus.destination ?? '',
          publicKey: connectionStatus.publicKey ?? '',
        },
        {
          onSuccess: (nextStatus) => {
            if (requestId !== connectionTestRequestRef.current) {
              return;
            }
            autoTestedConnectionRef.current = getStoredConnectionTestKey(nextStatus);
            setConnectionStatus(nextStatus);
            showToast({ message: localize('com_ui_langfuse_saved'), status: 'success' });
          },
          onError: (error) => {
            if (requestId !== connectionTestRequestRef.current) {
              return;
            }
            setConnectionTestState('failed');
            notify.error(getSaveErrorKey(error, secretConfigured));
          },
        },
      );
    };

    saveEnabledState();
  };

  const handlePromptSyncChange = (nextEnabled: boolean) => {
    setPromptSyncError(false);
    // The dialog unmounts once the switch is off; reset `open` so re-enabling keeps it closed.
    if (!nextEnabled) {
      setIsPromptsDialogOpen(false);
    }
    promptSyncMutation.mutate(
      { enabled: nextEnabled },
      {
        onSuccess: (nextStatus) => {
          setConnectionStatus(nextStatus);
        },
        onError: () => {
          setPromptSyncError(true);
        },
      },
    );
  };

  const handleSyncPrompts = () => {
    syncPromptsMutation.mutate(undefined, {
      onSuccess: (result) => {
        if (result.complete === false) {
          showToast({
            message: localize('com_ui_langfuse_prompt_sync_incomplete', {
              0: result.created,
              1: result.unchanged,
              2: result.skipped,
            }),
            status: 'warning',
          });
          return;
        }
        showToast({
          message: localize('com_ui_langfuse_prompt_sync_result', {
            0: result.created,
            1: result.unchanged,
            2: result.skipped,
          }),
          status: 'success',
        });
      },
      onError: (error) => {
        showToast({ message: getPromptErrorMessage(error, localize), status: 'error' });
      },
    });
  };

  if ((isConnectionLoading || status != null) && connectionStatus == null) {
    return (
      <>
        {renderHeader?.('checking')}
        <div data-testid="langfuse-connection-loading" role="status" className="space-y-4">
          {[0, 1, 2, 3, 4].map((row) =>
            row === 0 || row === 4 ? (
              <div key={row} className="flex min-h-11 items-center justify-between">
                <Skeleton className="h-4 w-24 rounded" />
                <Skeleton className="h-8 w-32 rounded-lg" />
              </div>
            ) : (
              <div key={row} className="space-y-2">
                <Skeleton className="h-5 w-24 rounded" />
                <Skeleton className="h-10 w-full rounded-lg" />
              </div>
            ),
          )}
          <span className="sr-only">{localize('com_ui_loading')}</span>
        </div>
      </>
    );
  }

  if (isConnectionError && connectionStatus == null) {
    return (
      <>
        {renderHeader?.('failed')}
        <ErrorCard
          message={localize('com_ui_langfuse_load_error')}
          actions={
            <Button
              variant="outline"
              size="sm"
              onClick={() => refetchConnection()}
              disabled={isConnectionFetching}
              aria-busy={isConnectionFetching}
            >
              <span className="inline-grid place-items-center">
                <span className={isConnectionFetching ? 'opacity-0' : undefined}>
                  {localize('com_ui_retry')}
                </span>
                {isConnectionFetching && <Spinner className="absolute size-4" aria-hidden="true" />}
              </span>
            </Button>
          }
        />
      </>
    );
  }

  return (
    <>
      {renderHeader?.(connectionTestState)}
      {connectionAvailable && (
        <section className="space-y-4">
          <span role="status" className="sr-only">
            {localize(getConnectionStatusLabelKey(connectionTestState))}
          </span>
          <Row label={localize('com_ui_langfuse_tracing')} className="px-0" id="langfuse-tracing">
            <Switch
              aria-labelledby="langfuse-tracing"
              aria-busy={updateMutation.isLoading && !isEditing}
              checked={connectionStatus?.enabled === true}
              disabled={
                isEditing ||
                busy ||
                (connectionStatus?.enabled !== true && !connectionDestinationAvailable)
              }
              onCheckedChange={handleEnabledChange}
            />
          </Row>
          <div className="space-y-2">
            <Label variant="field" id="langfuse-destination-label">
              {localize('com_ui_langfuse_destination')}
            </Label>
            <Dropdown
              value={destination}
              label={destination === '' ? localize('com_ui_select') : ''}
              onChange={(next) => {
                setDestination(next);
                connectionTestRequestRef.current += 1;
                if (secretConfigured && next !== connectionStatus?.destination) {
                  setIsEditingSecretKey(true);
                }
                setConnectionTestState('unverified');
              }}
              options={destinationOptions}
              disabled={destinations.length === 0 || busy}
              variant="field"
              className="w-full"
              triggerClassName="w-full"
              sameWidth
              testId="langfuse-destination"
              aria-labelledby="langfuse-destination-label"
            />
          </div>
          <div className="space-y-2">
            <Label variant="field" htmlFor="langfuse-public-token">
              {localize('com_ui_langfuse_public_key')}
            </Label>
            {secretConfigured && !isEditingPublicKey && (
              <Input
                type="button"
                className="cursor-pointer text-start"
                aria-label={`${localize('com_ui_edit')} ${localize('com_ui_langfuse_public_key')}`}
                disabled={busy}
                onClick={() => setIsEditingPublicKey(true)}
                value={displayPublicKey}
              />
            )}
            {publicKeyInputVisible && (
              <Input
                ref={publicKeyInputRef}
                id="langfuse-public-token"
                autoComplete="off"
                data-lpignore="true"
                data-1p-ignore="true"
                data-bwignore="true"
                data-form-type="other"
                value={publicKey}
                disabled={busy}
                placeholder="pk-lf-..."
                onChange={(e) => {
                  connectionTestRequestRef.current += 1;
                  const nextPublicKey = e.target.value;
                  setPublicKey(nextPublicKey);
                  if (
                    secretConfigured &&
                    nextPublicKey.trim() !== (connectionStatus?.publicKey ?? '')
                  ) {
                    setIsEditingSecretKey(true);
                  }
                  setConnectionTestState('unverified');
                }}
              />
            )}
          </div>
          <div className="space-y-2">
            <Label variant="field" htmlFor="langfuse-private-token">
              {localize('com_ui_langfuse_secret_key')}
            </Label>
            {secretConfigured && !isEditingSecretKey && (
              <Input
                type="button"
                className="cursor-pointer text-start"
                aria-label={`${localize('com_ui_edit')} ${localize('com_ui_langfuse_secret_key')}`}
                disabled={busy}
                onClick={() => setIsEditingSecretKey(true)}
                value={connectionStatus?.secretKeyPreview}
              />
            )}
            {secretInputVisible && (
              <SecretInput
                ref={secretKeyInputRef}
                id="langfuse-private-token"
                autoComplete="off"
                data-lpignore="true"
                data-1p-ignore="true"
                data-bwignore="true"
                data-form-type="other"
                value={secretKey}
                disabled={busy}
                placeholder="sk-lf-..."
                onChange={(e) => {
                  connectionTestRequestRef.current += 1;
                  setSecretKey(e.target.value);
                  setConnectionTestState('unverified');
                }}
              />
            )}
          </div>
        </section>
      )}

      {connectionStatus?.promptSync?.available === true && (
        <section>
          <h3 className={labelVariants({ variant: 'section', className: 'mb-1' })}>
            {localize('com_ui_prompts')}
          </h3>
          <Row
            id="langfuse-prompt-sync-label"
            label={localize('com_ui_langfuse_prompt_sync')}
            info={localize('com_ui_langfuse_prompt_sync_description')}
          >
            <Switch
              aria-busy={promptSyncMutation.isLoading}
              checked={connectionStatus.promptSync.enabled}
              onCheckedChange={handlePromptSyncChange}
              disabled={isSavingStatus || syncPromptsMutation.isLoading}
              aria-labelledby="langfuse-prompt-sync-label"
            />
            {connectionStatus.promptSync.enabled && canManagePrompts && (
              <Button
                variant="outline"
                disabled={busy}
                aria-busy={syncPromptsMutation.isLoading}
                aria-label={
                  syncPromptsMutation.isLoading
                    ? localize('com_ui_langfuse_prompt_sync_running')
                    : undefined
                }
                onClick={handleSyncPrompts}
              >
                <span className="inline-grid place-items-center">
                  <span className={syncPromptsMutation.isLoading ? 'opacity-0' : undefined}>
                    {localize('com_ui_langfuse_prompt_sync_run')}
                  </span>
                  {syncPromptsMutation.isLoading && (
                    <Spinner className="absolute size-4" aria-hidden="true" />
                  )}
                </span>{' '}
              </Button>
            )}
          </Row>
          {promptSyncError && (
            <p className="text-text-destructive text-xs">
              {localize('com_ui_langfuse_prompt_sync_error')}
            </p>
          )}
          {connectionStatus.promptSync.enabled && (
            <Row label={localize('com_ui_langfuse_synced_prompts')}>
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => setIsPromptsDialogOpen(true)}
              >
                {localize('com_ui_langfuse_prompt_sync_open')}
              </Button>
            </Row>
          )}
        </section>
      )}

      {connectionStatus?.promptSync?.enabled === true && (
        <LangfusePromptsDialog open={isPromptsDialogOpen} onOpenChange={setIsPromptsDialogOpen} />
      )}
      {connectionAvailable && isEditing && (
        <OGDialogFooter>
          <Button
            variant="submit"
            disabled={!canSubmit || busy || !destinations.some(({ key }) => key === destination)}
            aria-busy={updateMutation.isLoading}
            onClick={handleSave}
          >
            <span className="inline-grid place-items-center">
              <span className={updateMutation.isLoading ? 'opacity-0' : undefined}>
                {localize('com_ui_save')}
              </span>
              {updateMutation.isLoading && (
                <Spinner className="absolute size-4" aria-hidden="true" />
              )}
            </span>
          </Button>
        </OGDialogFooter>
      )}
    </>
  );
}
