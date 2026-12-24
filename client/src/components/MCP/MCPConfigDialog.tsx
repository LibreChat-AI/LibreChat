import { useId, useRef, useState, useEffect } from 'react';
import { useSetAtom } from 'jotai';
import {
  Alert,
  Button,
  Spinner,
  OGDialog,
  CustomIcon,
  SectionIcons,
  OGDialogTitle,
  OGDialogFooter,
  OGDialogContent,
} from '@librechat/client';
import type { MCPField } from './Field';
import { getMCPControlState, getMCPDisplayStatus } from './mcpServerUtils';
import { getMCPStatusColor, getMCPStatusLabelKey } from './mcpServerUtils';
import { useMCPAuthValuesQuery } from '~/data-provider/Tools/queries';
import { useLocalize, useMCPServerManager } from '~/hooks';
import { useMCPRefresh } from '~/hooks/MCP/useMCPRefresh';
import { mcpFailureKeys } from '~/hooks/MCP/errors';
import { mcpDialogServerAtom } from '~/store/mcp';
import ErrorCard from '~/components/ui/ErrorCard';
import Revoke from './Revoke';
import SignIn from './SignIn';
import { cn } from '~/utils';
import Field from './Field';

interface ServerProps {
  serverName: string;
  conversationId?: string | null;
  storageContextKey?: string;
  /** Called when the user gives up on signing in. */
  onCancel?: () => void;
}

interface MCPConfigDialogProps extends ServerProps {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
}

const noFields: Record<string, MCPField> = {};
/** On-demand servers rest in these states: there is no connection to make, only values to keep. */
const restingStates = new Set(['on_demand', 'needs_configuration', 'unknown', 'disconnected']);

function Server({ serverName, conversationId, storageContextKey, onCancel }: ServerProps) {
  const localize = useLocalize();
  const id = useId();
  const mainRef = useRef<HTMLButtonElement>(null);
  const revokeRef = useRef<HTMLButtonElement>(null);
  const setDialogServer = useSetAtom(mcpDialogServerAtom);
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [removed, setRemoved] = useState<Record<string, boolean>>({});
  const [missing, setMissing] = useState<string[]>([]);
  const [confirming, setConfirming] = useState(false);
  /** Remounts the controls after a save, so a typed secret turns back into dots. */
  const [version, setVersion] = useState(0);

  const {
    getFailure,
    isRemoving,
    getOAuthUrl,
    clearFailure,
    connectServer,
    isInitializing,
    connectionViews,
    cancelOAuthFlow,
    disconnectServer,
    connectionStatus,
    availableMCPServersMap,
  } = useMCPServerManager({ conversationId, storageContextKey, observeToolAuthorization: true });
  useMCPRefresh({ enabled: availableMCPServersMap?.[serverName] != null });

  const server = availableMCPServersMap?.[serverName];
  const fields = server?.customUserVars ?? noFields;
  const names = Object.keys(fields);
  /** The values are shown here, so a change made elsewhere has to arrive when the dialog opens. */
  const saved = useMCPAuthValuesQuery(serverName, { refetchOnMount: 'always' });
  const flags = saved.data?.authValueFlags ?? {};
  const values = saved.data?.authValues ?? {};
  const unread = saved.data == null;

  /** The text in a control: what was typed, else the saved value where it may be shown. */
  const textOf = (name: string) => typed[name] ?? values[name] ?? '';

  const title = server?.title?.trim() || serverName;
  const status = connectionStatus?.[serverName];
  const view = connectionViews[serverName];
  const url = getOAuthUrl(serverName);
  const removing = isRemoving(serverName);
  const initializing = isInitializing(serverName);
  /** A sign-in under way elsewhere, or before a reload: this page has no link for it. */
  const pending =
    !initializing && status?.requiresOAuth === true && status.connectionState === 'connecting';
  const waiting = url != null || pending;
  const busy = removing || (initializing && url == null);
  const onDemand =
    (view?.requestScoped ?? status?.requestScoped) === true &&
    restingStates.has(view?.state ?? 'unknown');
  const connected = !onDemand && getMCPControlState(status, view) === 'connected';

  const signedIn = saved.data?.signedIn ?? status?.authorizationState === 'authorized';
  const hasValues = names.some((name) => flags[name]);
  const removable = unread
    ? connected && (names.length > 0 || status?.requiresOAuth === true)
    : hasValues || signedIn;
  const dirty = names.some(
    (name) => (removed[name] && flags[name]) || textOf(name) !== (values[name] ?? ''),
  );

  const failure = getFailure(serverName);
  /** A connection made since then settles a failed one. */
  const showsFailure =
    failure != null && !busy && !(connected && !['save', 'remove', 'disconnect'].includes(failure));

  /** While the dialog is open it reports for the server. Its report ends with it. */
  useEffect(() => {
    setDialogServer(serverName);
    return () => {
      setDialogServer((current) => (current === serverName ? null : current));
      clearFailure(serverName);
    };
  }, [serverName, setDialogServer, clearFailure]);

  /** A disabled button drops focus to the dialog; give it back once it can be pressed again. */
  useEffect(() => {
    const main = mainRef.current;
    if (!busy && main && document.activeElement?.contains(main)) {
      main.focus();
    }
  }, [busy]);

  const reset = () => {
    setTyped({});
    setRemoved({});
    setMissing([]);
    setVersion((current) => current + 1);
  };

  const submit = () => {
    if (pending) {
      /** Asks for the link of the sign-in again. */
      void connectServer(serverName);
      return;
    }
    if (busy || (unread && names.length > 0)) return;
    const changes: Record<string, string | null> = {};
    const empty: string[] = [];
    for (const name of names) {
      const text = textOf(name);
      const optional = fields[name].optional === true;
      const cleared = values[name] != null && text.trim() === '';
      if (flags[name] && (removed[name] || (cleared && optional))) {
        changes[name] = null;
      } else if (text.trim() === '') {
        if (!optional && (!flags[name] || cleared)) empty.push(name);
      } else if (text !== values[name]) {
        changes[name] = text;
      }
    }
    setMissing(empty);
    if (empty.length > 0) {
      document.getElementById(`${id}-${empty[0]}`)?.focus();
      return;
    }
    void connectServer(serverName, changes, reset);
  };

  const statusKey =
    view?.state === 'succeeded' && !busy && !waiting
      ? 'com_nav_mcp_status_connected'
      : getMCPStatusLabelKey(status, busy, view, waiting);
  const expired =
    !busy && !waiting && signedIn && !connected && view?.state === 'needs_authorization';
  const displayed =
    view?.state === 'succeeded'
      ? { requiresOAuth: false, connectionState: 'connected' as const }
      : getMCPDisplayStatus(status, view);

  const reconnects = connected && !dirty && !pending;
  let mainLabel = localize('com_nav_mcp_connect');
  if (reconnects) mainLabel = localize('com_nav_mcp_reconnect');
  else if (connected || onDemand) mainLabel = localize('com_ui_save');

  let secondLabel = localize('com_ui_mcp_remove_sign_in');
  if (connected) secondLabel = localize('com_ui_disconnect');
  else if (hasValues) secondLabel = localize('com_ui_mcp_remove_values');

  const loadFailed = names.length > 0 && unread && saved.isError;
  /** Values that could not be read must not be overwritten unseen. */
  const showsMain = !loadFailed || connected;
  const showsSecond = !waiting && removable && (!busy || removing);
  const hasActions = showsMain || showsSecond || waiting;

  const header = (
    <div className="flex items-start gap-3 pe-10">
      {server?.iconPath ? (
        <span className="shrink-0 overflow-hidden rounded-lg">
          <CustomIcon src={server.iconPath} className="block size-8 object-cover" alt="" />
        </span>
      ) : (
        <span
          className="bg-surface-tertiary text-text-secondary flex size-8 shrink-0 items-center justify-center rounded-lg"
          aria-hidden="true"
        >
          <SectionIcons.mcp className="size-5" />
        </span>
      )}
      <div className="flex min-w-0 flex-col gap-0.5">
        <OGDialogTitle className="break-words">{title}</OGDialogTitle>
        <div role="status" className="text-text-secondary text-sm">
          {(statusKey || expired) && (
            <span className="flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className={cn(
                  'size-2 shrink-0 rounded-full',
                  getMCPStatusColor(displayed, busy, waiting || expired),
                )}
              />
              {localize(expired || !statusKey ? 'com_ui_mcp_status_expired' : statusKey)}
            </span>
          )}
        </div>
      </div>
    </div>
  );

  const cancel = () => {
    cancelOAuthFlow(serverName);
    onCancel?.();
  };

  if (url != null) {
    return (
      <>
        {header}
        <SignIn url={url} onCancel={cancel} />
      </>
    );
  }

  return (
    <>
      {header}
      <form
        className="flex min-h-0 flex-col gap-4"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          if (!reconnects && !(onDemand && !dirty)) submit();
        }}
      >
        {names.length > 0 && (
          <div className="-mx-2 flex min-h-0 flex-col gap-4 overflow-y-auto px-2 pb-1">
            {loadFailed ? (
              <ErrorCard
                message={localize('com_ui_mcp_error_load')}
                action={{
                  label: localize('com_ui_retry'),
                  disabled: saved.isFetching,
                  onClick: () => void saved.refetch(),
                }}
              />
            ) : (
              names.map((name) => (
                <Field
                  key={`${name}-${version}`}
                  id={`${id}-${name}`}
                  field={fields[name]}
                  value={textOf(name)}
                  secret={
                    fields[name].sensitive !== false ||
                    (flags[name] === true && values[name] == null)
                  }
                  saved={flags[name] === true}
                  loading={unread}
                  disabled={busy || waiting}
                  removing={flags[name] === true && removed[name] === true}
                  missing={missing.includes(name)}
                  onChange={(text) => {
                    setTyped((current) => ({ ...current, [name]: text }));
                    setMissing((current) => current.filter((item) => item !== name));
                  }}
                  onRemove={(next) => {
                    setTyped(({ [name]: _dropped, ...rest }) => rest);
                    setRemoved((current) => ({ ...current, [name]: next }));
                  }}
                />
              ))
            )}
          </div>
        )}
        {showsFailure && (
          <Alert variant="error">{localize(mcpFailureKeys[failure], { 0: title })}</Alert>
        )}
        {hasActions && (
          <OGDialogFooter>
            {waiting && (
              <Button type="button" variant="outline" onClick={cancel}>
                {localize('com_ui_cancel')}
              </Button>
            )}
            {showsSecond && (
              <Button
                ref={revokeRef}
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => setConfirming(true)}
              >
                {removing && <Spinner className="size-4" />}
                {secondLabel}
              </Button>
            )}
            {showsMain && (
              <Button
                ref={mainRef}
                data-autofocus
                type={reconnects ? 'button' : 'submit'}
                variant={reconnects ? 'outline' : 'submit'}
                disabled={busy || (!pending && names.length > 0 && unread) || (onDemand && !dirty)}
                onClick={reconnects ? submit : undefined}
              >
                {busy && !removing && <Spinner className="size-4" />}
                {mainLabel}
              </Button>
            )}
          </OGDialogFooter>
        )}
      </form>
      <Revoke
        serverName={serverName}
        connected={connected}
        open={confirming}
        onOpenChange={setConfirming}
        triggerRef={revokeRef}
        onConfirm={() => {
          reset();
          void disconnectServer(serverName, connected ? 'disconnect' : 'remove');
        }}
      />
    </>
  );
}

/** A server's dialog: whether it is connected, the values it asks this user for, and one main action. */
export default function MCPConfigDialog({ isOpen, onOpenChange, ...server }: MCPConfigDialogProps) {
  const openerRef = useRef<Element | null>(null);
  return (
    <OGDialog open={isOpen} onOpenChange={onOpenChange}>
      <OGDialogContent
        className="flex w-11/12 max-w-md flex-col overflow-hidden"
        focusOutline="hidden"
        aria-describedby={undefined}
        onCloseAutoFocus={(event) => {
          const opener = openerRef.current;
          if (opener instanceof HTMLElement && opener.isConnected) {
            event.preventDefault();
            opener.focus();
          }
        }}
        onOpenAutoFocus={(event) => {
          /** Its openers hold the state themselves, so there is no trigger to go back to. */
          openerRef.current = document.activeElement;
          const content = event.currentTarget as HTMLElement;
          const target =
            content.querySelector<HTMLElement>('input:not([readonly]):not([disabled])') ??
            content.querySelector<HTMLElement>('[data-autofocus]:not([disabled])') ??
            content;
          event.preventDefault();
          target.focus();
        }}
      >
        <Server key={server.serverName} {...server} />
      </OGDialogContent>
    </OGDialog>
  );
}
