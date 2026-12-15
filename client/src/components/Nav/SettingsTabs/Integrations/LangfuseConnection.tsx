import { useState, useEffect, useRef } from 'react';
import {
  Button,
  Dropdown,
  Chip,
  Input,
  SecretInput,
  Spinner,
  Switch,
  useToastContext,
} from '@librechat/client';
import type {
  TLangfuseConnectionStatus,
  TLangfuseConnectionTestErrorCode,
} from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import {
  useGetStartupConfig,
  useGetLangfuseConnectionQuery,
  useUpdateLangfuseConnectionMutation,
  useTestLangfuseConnectionMutation,
  useUpdateLangfusePromptSyncMutation,
  useSyncLangfusePromptsMutation,
} from '~/data-provider';
import LangfusePromptsDialog from './LangfusePromptsDialog';
import Row from '~/components/Nav/Settings/Row';
import { getPromptErrorMessage } from '~/utils';
import { useLocalize } from '~/hooks';

type ConnectionTestState = 'idle' | 'unverified' | 'checking' | 'connected' | 'failed';

function getStoredConnectionTestKey(status?: TLangfuseConnectionStatus): string | undefined {
  if (status?.configured !== true || !status.destination || !status.publicKey) {
    return undefined;
  }

  return [status.destination, status.publicKey].join('\u0000');
}

function statusTone(state: ConnectionTestState) {
  if (state === 'failed') return 'error';
  return state === 'connected' ? 'success' : 'neutral';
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

function getConnectionTestErrorLabelKey(
  errorCode?: TLangfuseConnectionTestErrorCode,
): TranslationKeys {
  switch (errorCode) {
    case 'invalid_credentials':
      return 'com_ui_langfuse_test_invalid_credentials';
    case 'access_denied':
      return 'com_ui_langfuse_test_access_denied';
    case 'rate_limited':
      return 'com_ui_langfuse_test_rate_limited';
    case 'server_error':
      return 'com_ui_langfuse_test_server_error';
    case 'timeout':
      return 'com_ui_langfuse_test_timeout';
    case 'missing_secret':
      return 'com_ui_langfuse_test_missing_secret';
    case 'stored_secret_unavailable':
      return 'com_ui_langfuse_test_stored_secret_unavailable';
    case 'unexpected_response':
      return 'com_ui_langfuse_test_unexpected_response';
    case 'unreachable':
    default:
      return 'com_ui_langfuse_test_error';
  }
}

function getDisplayPublicKey(publicKey: string): string {
  const trimmedPublicKey = publicKey.trim();
  if (trimmedPublicKey.length <= 12) {
    return trimmedPublicKey;
  }

  return `${trimmedPublicKey.slice(0, 6)}...${trimmedPublicKey.slice(-4)}`;
}

export default function LangfuseConnection() {
  const localize = useLocalize();
  const { showToast } = useToastContext();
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
  const [connectionTestMessage, setConnectionTestMessage] = useState('');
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
    if (!connectionStatus || !connectionAvailable) {
      return;
    }
    if (!storedConnectionTestKey) {
      return;
    }

    if (!connectionStatus.destinations?.some(({ key }) => key === connectionStatus.destination)) {
      connectionTestRequestRef.current += 1;
      setConnectionTestState('failed');
      setConnectionTestMessage(localize('com_ui_langfuse_destination_removed'));
      return;
    }

    if (autoTestedConnectionRef.current === storedConnectionTestKey) {
      return;
    }

    autoTestedConnectionRef.current = storedConnectionTestKey;
    const requestId = ++connectionTestRequestRef.current;
    setConnectionTestState('checking');
    testMutation.mutate(
      {
        destination: connectionStatus.destination ?? '',
        publicKey: connectionStatus.publicKey ?? '',
      },
      {
        onSuccess: (result) => {
          if (requestId !== connectionTestRequestRef.current) {
            return;
          }
          setConnectionTestState(result.success ? 'connected' : 'failed');
          setConnectionTestMessage(
            result.success ? '' : localize(getConnectionTestErrorLabelKey(result.errorCode)),
          );
        },
        onError: () => {
          if (requestId !== connectionTestRequestRef.current) {
            return;
          }
          setConnectionTestState('failed');
          setConnectionTestMessage(localize('com_ui_langfuse_test_error'));
        },
      },
    );
  }, [connectionStatus, connectionAvailable, localize, testMutation]);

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
        autoTestedConnectionRef.current = getStoredConnectionTestKey(nextStatus);
        setConnectionStatus(nextStatus);
        setConnectionTestState('connected');
        setConnectionTestMessage('');
        setSecretKey('');
        setIsEditingPublicKey(false);
        setIsEditingSecretKey(false);
        showToast({ message: localize('com_ui_langfuse_saved'), status: 'success' });
      },
      onError: () => {
        setConnectionTestState('failed');
        setConnectionTestMessage(localize('com_ui_langfuse_save_error'));
        showToast({ message: localize('com_ui_langfuse_save_error'), status: 'error' });
      },
    });
  };

  const testConnection = (nextDestination: string) => {
    const requestId = ++connectionTestRequestRef.current;
    const credentialsChanged =
      nextDestination !== (connectionStatus?.destination ?? '') ||
      trimmedPublicKey !== (connectionStatus?.publicKey ?? '');

    if (secretConfigured && credentialsChanged) {
      setIsEditingSecretKey(true);
    }

    if (
      nextDestination === '' ||
      trimmedPublicKey === '' ||
      ((!secretConfigured || credentialsChanged) && trimmedSecretKey === '')
    ) {
      setConnectionTestState(credentialsChanged ? 'unverified' : 'idle');
      setConnectionTestMessage('');
      return;
    }

    setConnectionTestState('checking');
    setConnectionTestMessage('');
    testMutation.mutate(
      {
        destination: nextDestination,
        publicKey: trimmedPublicKey,
        ...(trimmedSecretKey ? { secretKey: trimmedSecretKey } : {}),
      },
      {
        onSuccess: (result) => {
          if (requestId !== connectionTestRequestRef.current) {
            return;
          }
          setConnectionTestState(result.success ? 'connected' : 'failed');
          setConnectionTestMessage(
            result.success ? '' : localize(getConnectionTestErrorLabelKey(result.errorCode)),
          );
        },
        onError: () => {
          if (requestId !== connectionTestRequestRef.current) {
            return;
          }
          setConnectionTestState('failed');
          setConnectionTestMessage(localize('com_ui_langfuse_test_error'));
        },
      },
    );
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
          onError: () => {
            if (requestId !== connectionTestRequestRef.current) {
              return;
            }
            showToast({ message: localize('com_ui_langfuse_save_error'), status: 'error' });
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

  if (isConnectionLoading && connectionStatus == null) {
    return (
      <div
        data-testid="langfuse-connection-loading"
        className="flex items-center justify-center py-12"
      >
        <Spinner tone="secondary" className="h-6 w-6" />
        <span className="sr-only">{localize('com_ui_loading')}</span>
      </div>
    );
  }

  if (isConnectionError && connectionStatus == null) {
    return (
      <div className="flex flex-col items-center gap-3 px-6 py-10 text-center">
        <p className="text-text-secondary text-sm">{localize('com_ui_langfuse_load_error')}</p>
        <Button
          variant="outline"
          size="sm"
          onClick={() => refetchConnection()}
          disabled={isConnectionFetching}
        >
          {localize('com_ui_retry')}
        </Button>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      {connectionAvailable && (
        <section>
          <h3 className="text-text-secondary mb-1 text-xs font-medium uppercase">
            {localize('com_ui_events_connection')}
          </h3>
          <Row
            label={localize('com_ui_langfuse_tracing')}
            info={localize('com_ui_langfuse_beta_info')}
            id="langfuse-tracing"
          >
            <Switch
              aria-labelledby="langfuse-tracing"
              checked={connectionStatus?.enabled === true}
              disabled={
                isEditing ||
                busy ||
                (connectionStatus?.enabled !== true && !connectionDestinationAvailable)
              }
              onCheckedChange={handleEnabledChange}
            />
          </Row>
          <Row label={localize('com_ui_langfuse_destination')} id="langfuse-destination-label">
            <div className="w-32 sm:w-56">
              <Dropdown
                value={destination}
                label={destination === '' ? localize('com_ui_select') : ''}
                onChange={(next) => {
                  setDestination(next);
                  testConnection(next);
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
          </Row>
          <Row label={localize('com_ui_langfuse_public_key')} htmlFor="langfuse-public-token">
            <div className="w-32 sm:w-56">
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
                    setConnectionTestMessage('');
                  }}
                />
              )}
            </div>
          </Row>
          <Row label={localize('com_ui_langfuse_secret_key')} htmlFor="langfuse-private-token">
            <div className="w-32 sm:w-56">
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
                    setConnectionTestMessage('');
                  }}
                />
              )}
            </div>
          </Row>
          <Row
            label={localize('com_ui_channels_status_label')}
            description={
              connectionTestState === 'failed' ? (
                <span role="alert">{connectionTestMessage}</span>
              ) : undefined
            }
            info={
              connectionTestState === 'failed'
                ? localize('com_ui_langfuse_status_failed_hover')
                : undefined
            }
          >
            <Chip
              data-testid="langfuse-connection-status"
              tone={statusTone(connectionTestState)}
              aria-live="polite"
            >
              {connectionTestState === 'checking' && <Spinner className="size-3" />}
              {localize(getConnectionStatusLabelKey(connectionTestState))}
            </Chip>
          </Row>
          <Row label={localize('com_ui_langfuse_test_connection')}>
            <Button
              variant="outline"
              disabled={!canSubmit || busy || !destinations.some(({ key }) => key === destination)}
              onClick={() => testConnection(destination)}
            >
              {localize('com_ui_events_test_run')}
            </Button>
            {isEditing && (
              <Button variant="submit" disabled={!canSubmit || busy} onClick={handleSave}>
                {localize(testMutation.isLoading ? 'com_ui_langfuse_testing' : 'com_ui_save')}
              </Button>
            )}
          </Row>
        </section>
      )}

      {connectionStatus?.promptSync?.available === true && (
        <section>
          <h3 className="text-text-secondary mb-1 text-xs font-medium uppercase">
            {localize('com_ui_prompts')}
          </h3>
          <Row
            id="langfuse-prompt-sync-label"
            label={localize('com_ui_langfuse_prompt_sync')}
            info={localize('com_ui_langfuse_prompt_sync_description')}
          >
            <Switch
              checked={connectionStatus.promptSync.enabled}
              onCheckedChange={handlePromptSyncChange}
              disabled={isSavingStatus || syncPromptsMutation.isLoading}
              aria-labelledby="langfuse-prompt-sync-label"
            />
          </Row>
          {promptSyncError && (
            <p className="text-text-destructive text-xs">
              {localize('com_ui_langfuse_prompt_sync_error')}
            </p>
          )}
          {connectionStatus.promptSync.enabled && (
            <Row label={localize('com_ui_langfuse_synced_prompts')}>
              {canManagePrompts && (
                <Button variant="submit" size="sm" disabled={busy} onClick={handleSyncPrompts}>
                  {syncPromptsMutation.isLoading ? (
                    <span className="flex items-center gap-2">
                      <Spinner className="h-4 w-4" />
                      {localize('com_ui_langfuse_prompt_sync_running')}
                    </span>
                  ) : (
                    localize('com_ui_langfuse_prompt_sync_run')
                  )}
                </Button>
              )}
              <Button
                variant="outline"
                size="sm"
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
    </div>
  );
}
