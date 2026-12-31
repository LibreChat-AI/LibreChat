import { useId, useRef, useState, useEffect } from 'react';
import { useSetAtom } from 'jotai';
import {
  Alert,
  Button,
  ErrorCard,
  Spinner,
  OGDialog,
  OGDialogTitle,
  OGDialogFooter,
  OGDialogContent,
} from '@librechat/client';
import type { MCPField } from './Field';
import { getMcpStatus } from '~/components/SidePanel/Agents/Tools/items/auth';
import { useMCPAuthValuesQuery } from '~/data-provider/Tools/queries';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import { useLocalize, useMCPServerManager } from '~/hooks';
import { useMCPRefresh } from '~/hooks/MCP/useMCPRefresh';
import { getMCPControlState } from './mcpServerUtils';
import { mcpFailureKeys } from '~/hooks/MCP/errors';
import { mcpDialogServerAtom } from '~/store/mcp';
import ServerIcon from './ServerIcon';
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
    getServerStatusIconProps,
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
  const savedFailure = useQueryFailure(saved, serverName);
  const flags = saved.data?.authValueFlags ?? {};
  const values = saved.data?.authValues ?? {};
  const unread = saved.data == null;

  /** The text in a control: what was typed, else the saved value where it may be shown. */
  const savedValue = (name: string) =>
    fields[name].sensitive === false ? values[name] : undefined;
  const textOf = (name: string) => typed[name] ?? savedValue(name) ?? '';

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
    !pending &&
    (view?.requestScoped ?? status?.requestScoped) === true &&
    restingStates.has(view?.state ?? 'unknown');
  const connected = !onDemand && getMCPControlState(status, view) === 'connected';

  const canDisconnect = connected || status?.authorizationState === 'authorized';
  const signedIn = saved.data?.signedIn || status?.authorizationState === 'authorized';
  const hasValues = names.some((name) => flags[name]);
  const removable = unread
    ? canDisconnect && (names.length > 0 || status?.requiresOAuth === true)
    : hasValues || signedIn;
  const dirty = names.some(
    (name) =>
      (removed[name] && flags[name]) ||
      (textOf(name).trim() ? textOf(name) : '') !== (savedValue(name) ?? ''),
  );

  const failure = getFailure(serverName);
  const showsFailure = failure != null && !busy && !(connected && failure === 'connect');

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
      const cleared = savedValue(name) != null && text.trim() === '';
      if (flags[name] && (removed[name] || (cleared && optional))) {
        changes[name] = null;
      } else if (text.trim() === '') {
        if (!optional && (!flags[name] || cleared)) empty.push(name);
      } else if (text !== savedValue(name)) {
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

  const statusProps = getServerStatusIconProps(serverName);
  const badge = getMcpStatus(
    { isConfigured: server != null, isConnected: connected },
    statusProps,
    localize,
  );
  const reconnects = connected && !dirty && !pending;
  let mainLabel = localize('com_nav_mcp_connect');
  if (pending) mainLabel = localize('com_ui_mcp_show_link');
  else if (reconnects) mainLabel = localize('com_nav_mcp_reconnect');
  else if (connected || onDemand) mainLabel = localize('com_ui_save');

  let secondLabel = localize('com_ui_mcp_remove_sign_in');
  if (canDisconnect) secondLabel = localize('com_ui_disconnect');
  else if (hasValues) secondLabel = localize('com_ui_mcp_remove_values');

  const loadFailure = names.length > 0 ? savedFailure : null;
  const loadFailed = loadFailure != null && unread;
  /** Values that could not be read must not be overwritten unseen. */
  const showsMain = !loadFailed || connected;
  const showsSecond = !waiting && removable && (!busy || removing);
  const hasActions = showsMain || showsSecond || waiting;

  const header = (
    <div className="relative flex items-start gap-3 pe-10">
      <ServerIcon src={statusProps.tool?.icon || server?.iconPath} />
      <div className="flex min-w-0 flex-col gap-0.5">
        <OGDialogTitle className="break-words">{title}</OGDialogTitle>
        <div role="status" className="text-text-secondary text-sm">
          <span
            aria-hidden="true"
            className={cn(
              'border-surface-dialog absolute start-6 top-6 size-3 rounded-full border-2',
              badge.tone,
            )}
          />
          {badge.label}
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
            {loadFailure != null && (
              <ErrorCard
                message={localize('com_ui_mcp_error_load')}
                manualRetryFailed={loadFailure.manualRetryFailed}
                action={retryAction(loadFailure, localize('com_ui_retry'))}
              />
            )}
            {!loadFailed &&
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
              ))}
          </div>
        )}
        {showsFailure && (
          <Alert variant="error">{localize(mcpFailureKeys[failure], { 0: title })}</Alert>
        )}
        {hasActions && (
          <OGDialogFooter>
            {waiting && (
              <Button type="button" className="h-10" variant="outline" onClick={cancel}>
                {localize('com_ui_cancel')}
              </Button>
            )}
            {showsSecond && (
              <Button
                ref={revokeRef}
                className="h-10"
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
                className="h-10"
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
        connected={canDisconnect}
        open={confirming}
        onOpenChange={setConfirming}
        triggerRef={revokeRef}
        onConfirm={async () => {
          if (await disconnectServer(serverName, canDisconnect ? 'disconnect' : 'remove')) reset();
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
