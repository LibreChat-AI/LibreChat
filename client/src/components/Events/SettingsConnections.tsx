import { useEffect, useId, useRef, useState } from 'react';
import { Plug } from 'lucide-react';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import { Alert, Button, OGDialog, OGDialogTemplate } from '@librechat/client';
import type { ConnectionProvider } from 'librechat-data-provider';
import { useEventSetupAccess, useEventSetupConnections } from '~/data-provider/Events';
import { leaveGuardAtom } from '~/components/Workspace/Page/guard';
import { settingsOpenAtom } from '~/components/Nav/Settings';
import { useClockFormat, useLocalize } from '~/hooks';
import { useGetStartupConfig } from '~/data-provider';
import { eventConnectionsDialogAtom } from './state';
import Connections from './Connections';
import Letters from './Letters';
import Sources from './Sources';

/**
 * Event connections row inside Settings > Account > Connected accounts, beside Slack workspaces.
 * Summarizes connected providers and opens the shared Connections, Sources, and Letters setup in a dialog.
 */
export default function SettingsConnections() {
  const localize = useLocalize();
  const id = useId();
  const hour12 = useClockFormat();
  const leaveGuard = useAtomValue(leaveGuardAtom);
  const setSettingsOpen = useSetAtom(settingsOpenAtom);
  const { data: startupConfig } = useGetStartupConfig();
  const eventsOn =
    startupConfig?.agentEventsEnabled === true &&
    startupConfig.automationsUnavailable !== 'clustered';
  const access = useEventSetupAccess(eventsOn);
  const canList =
    eventsOn &&
    access.data != null &&
    (access.data.read === true || access.data.manage === true || access.data.use === true);
  const list = useEventSetupConnections(canList);
  const [dialogRequest, setDialogRequest] = useAtom(eventConnectionsDialogAtom);
  const [open, setOpen] = useState(false);
  const [requestNonce, setRequestNonce] = useState(0);
  const [initialProvider, setInitialProvider] = useState<ConnectionProvider | undefined>();
  const manageRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (dialogRequest == null) {
      return;
    }
    if (canList) {
      setInitialProvider(dialogRequest.provider === 'discord' ? undefined : dialogRequest.provider);
      setRequestNonce(dialogRequest.nonce);
      setOpen(true);
      setDialogRequest(null);
      return;
    }
    if (access.isError || !access.isLoading) {
      setDialogRequest(null);
    }
  }, [dialogRequest, canList, access.isError, access.isLoading, setDialogRequest]);

  if (!eventsOn) {
    return null;
  }
  if (!access.isLoading && !access.isError && !canList) {
    return null;
  }

  const activeCount = (list.data?.connections ?? []).filter(
    (entry) => entry.status === 'active',
  ).length;
  let description = localize('com_ui_events_connections_row_description');
  if (access.isLoading || (canList && list.isLoading)) {
    description = localize('com_ui_loading');
  } else if (activeCount > 0) {
    description = localize(
      activeCount === 1
        ? 'com_ui_events_connections_connected_one'
        : 'com_ui_events_connections_connected_other',
      { count: activeCount },
    );
  }

  const buttonLabel = localize(
    activeCount > 0 || access.data?.manage !== true
      ? 'com_ui_manage'
      : 'com_ui_events_connections_setup',
  );

  return (
    <section aria-labelledby={`${id}-title`} data-testid="settings-event-connections">
      <div className="flex items-center gap-3">
        <span
          className="border-border-light bg-surface-secondary text-text-primary flex size-10 shrink-0 items-center justify-center rounded-lg border"
          aria-hidden="true"
        >
          <Plug className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <h3 id={`${id}-title`} className="text-text-primary text-sm font-medium">
            {localize('com_ui_events_connections_title')}
          </h3>
          <p className="text-text-secondary mt-0.5 text-xs">{description}</p>
        </div>
        <Button
          ref={manageRef}
          type="button"
          variant="outline"
          aria-describedby={`${id}-title`}
          disabled={access.isLoading || access.data == null}
          onClick={() => {
            setInitialProvider(undefined);
            setRequestNonce((count) => count + 1);
            setOpen(true);
          }}
        >
          {buttonLabel}
        </Button>
      </div>
      {(access.isError || (canList && list.isError)) && (
        <div className="mt-3 flex flex-col items-start gap-2">
          <Alert variant="error">{localize('com_ui_events_connections_error')}</Alert>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={access.isFetching || list.isFetching}
            onClick={() => {
              if (access.isError) {
                void access.refetch();
              }
              if (canList && list.isError) {
                void list.refetch();
              }
            }}
          >
            {localize('com_ui_retry')}
          </Button>
        </div>
      )}
      {access.data != null && (
        <OGDialog
          open={open}
          onOpenChange={(next) => {
            setOpen(next);
            if (!next) {
              setInitialProvider(undefined);
            }
          }}
          triggerRef={manageRef}
        >
          <OGDialogTemplate
            className="max-w-2xl"
            mainClassName="max-h-[70vh] overflow-y-auto"
            title={localize('com_ui_events_connections')}
            description={localize('com_ui_events_connections_description')}
            showCancelButton={false}
            showCloseButton={true}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              manageRef.current?.focus();
            }}
            selection={
              <Button type="button" variant="outline" onClick={() => setOpen(false)}>
                {localize('com_ui_close')}
              </Button>
            }
            main={
              <div className="flex flex-col gap-6">
                <Connections
                  key={requestNonce}
                  access={access.data}
                  initialProvider={initialProvider}
                  webhooks={<Sources access={access.data} />}
                  go={(url) => {
                    if (leaveGuard != null) {
                      setOpen(false);
                      setSettingsOpen(false);
                      leaveGuard(() => window.location.assign(url));
                      return;
                    }
                    window.location.assign(url);
                  }}
                />
                <Letters access={access.data} hour12={hour12} />
              </div>
            }
          />
        </OGDialog>
      )}
    </section>
  );
}
