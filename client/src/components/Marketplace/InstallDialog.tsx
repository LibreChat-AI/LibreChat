import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { QueryKeys, ListingErrorCodes } from 'librechat-data-provider';
import {
  Alert,
  Button,
  Checkbox,
  Label,
  OGDialog,
  Spinner,
  OGDialogTemplate,
} from '@librechat/client';
import type { TListingDetail, TListingInstall, TListingSummary } from 'librechat-data-provider';
import {
  useListingInstallQuery,
  useInstallListingMutation,
  useUninstallListingMutation,
  useUpdateListingInstallMutation,
} from '~/data-provider';
import { errorCode, errorKey } from './meta';
import { Payload } from './Review/Content';
import Dependencies from './Dependencies';
import Capabilities from './Capabilities';
import { useLocalize } from '~/hooks';
import Connect from './Connect';
import TurnOn from './TurnOn';

const LABELS = {
  install: 'com_marketplace_install',
  update: 'com_marketplace_update',
  uninstall: 'com_marketplace_uninstall',
} as const;

/** How often a pending install is asked about, and how long before the dialog stops waiting. */
const POLL_MS = 2000;
const GIVE_UP_MS = 60000;

export type Intent = 'install' | 'update' | 'uninstall';

interface Props {
  listing: TListingSummary;
  detail: TListingDetail;
  intent: Intent;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * Installs, updates or removes a listing. It shows what the listing can do and what it needs,
 * then the steps the install leaves open: Connect for a server that needs the user's credentials
 * and an explicit, off-by-default Turn on for a skill.
 */
export default function InstallDialog({ listing, detail, intent, open, onOpenChange }: Props) {
  const localize = useLocalize();
  const queryClient = useQueryClient();
  const [started, setStarted] = useState<TListingInstall | null>(null);
  const [since, setSince] = useState(0);
  const [slow, setSlow] = useState(false);
  /** Whether this attempt has seen its install row: a concurrent install may not have made it yet. */
  const [seen, setSeen] = useState(false);
  const [failure, setFailure] = useState<string | undefined>();
  const [removed, setRemoved] = useState(false);
  const [deleteCopy, setDeleteCopy] = useState(false);
  const install = useInstallListingMutation();
  const update = useUpdateListingInstallMutation();
  const uninstall = useUninstallListingMutation();
  const pending = started?.state === 'pending';
  /* Fast while the dialog waits; after it gives up the query's own slower cadence keeps following
     the install until it settles, so the dialog and the detail page both see it. */
  const status = useListingInstallQuery(
    listing.id,
    pending && !slow
      ? {
          refetchInterval: (data) =>
            data?.state == null || data.state === 'pending' ? POLL_MS : false,
        }
      : undefined,
    listing.kind,
  );
  const polled = status.data;
  const settled =
    pending && status.dataUpdatedAt >= since && polled?.state && polled.state !== 'pending'
      ? polled
      : null;
  const result = settled ?? started;
  const fresh = pending && status.dataUpdatedAt >= since && polled != null;
  if (fresh && polled.state != null && !seen) {
    setSeen(true);
  }
  /** The row this attempt saw is gone (an uninstall or cleanup removed it): the wait is over. */
  const gone = fresh && seen && polled.state == null;
  const waiting = !gone && result?.state === 'pending';
  const busy = install.isLoading || update.isLoading || uninstall.isLoading;
  const version = detail.version;
  const versionId = version?.id;
  const payload = (version?.payload ?? {}) as { title?: string; apiKey?: unknown; oauth?: unknown };
  /* A takedown can move the install here while the dialog polls; it is neither success nor usable. */
  const unavailable = result?.state === 'disabled' || result?.state === 'orphaned';
  /** A settled row whose copy is gone (deleted meanwhile) is not a success. */
  const missing = result != null && result.installed === false && !waiting && !unavailable;
  const done =
    removed ||
    (result != null && result.state !== 'failed' && !unavailable && !waiting && !missing);
  /** A status request that failed while waiting stops the wait, so the user can retry. */
  const stalled = waiting && status.isError;
  const failed = failure != null || result?.state === 'failed' || missing || stalled || gone;
  const copyKind = listing.kind !== 'mcpServer';

  useEffect(() => {
    if (!waiting) {
      return;
    }
    const timer = setTimeout(() => setSlow(true), GIVE_UP_MS);
    return () => clearTimeout(timer);
    /** Each attempt (a new `since`) gets its own full wait before it is called slow. */
  }, [waiting, since]);

  const run = async () => {
    setFailure(undefined);
    try {
      if (intent === 'uninstall') {
        await uninstall.mutateAsync({
          id: listing.id,
          kind: listing.kind,
          deleteCopy: copyKind && deleteCopy,
        });
        setRemoved(true);
        return;
      }
      const next =
        intent === 'update'
          ? await update.mutateAsync({ id: listing.id, kind: listing.kind, versionId })
          : await install.mutateAsync({ id: listing.id, kind: listing.kind, versionId });
      /* Taken after the call: a status request already in flight when the user clicked can finish
         later still describing the previous attempt, so only a read after this one counts. */
      setSince(Date.now());
      setSlow(false);
      setSeen(false);
      void status.refetch();
      setStarted(next);
      if (next.state === 'failed') {
        setFailure(next.error?.code ?? '');
      }
    } catch (error) {
      const code = errorCode(error) ?? '';
      setFailure(code);
      /** The listing moved on while the dialog was open: reload it so the new version is shown. */
      if (code === ListingErrorCodes.VERSION_CHANGED) {
        void queryClient.invalidateQueries([QueryKeys.listing]);
      }
    }
  };

  const close = (next: boolean) => {
    if (!next) {
      setStarted(null);
      setSlow(false);
      setSeen(false);
      setFailure(undefined);
      setRemoved(false);
      setDeleteCopy(false);
    }
    onOpenChange(next);
  };

  const label = localize(LABELS[intent]);
  let action = failed ? localize('com_ui_retry') : label;
  if (busy || waiting) {
    action = localize('com_ui_loading');
  }

  const content = done ? (
    <div className="flex flex-col gap-3" aria-live="polite">
      <Alert variant="success">
        {localize(removed ? 'com_marketplace_uninstalled' : 'com_marketplace_done')}
      </Alert>
      {result?.state === 'needs_auth' && listing.kind === 'mcpServer' && (
        <Connect
          serverName={result.serverName ?? polled?.serverName}
          oauth={payload.oauth != null}
          credentials={payload.apiKey != null}
        />
      )}
      {result?.state === 'needs_auth' && listing.kind !== 'mcpServer' && (
        <Alert variant="warning">{localize('com_marketplace_needs_auth')}</Alert>
      )}
      {listing.kind === 'skill' && result?.targetId != null && <TurnOn skillId={result.targetId} />}
    </div>
  ) : (
    <div className="flex flex-col gap-4">
      {failed && (
        <Alert variant="error">{localize(errorKey(failure || result?.error?.code))}</Alert>
      )}
      {unavailable && !failed && (
        <Alert variant="error">{localize('com_marketplace_error_removed')}</Alert>
      )}
      {intent === 'uninstall' ? (
        <>
          <p className="text-text-secondary text-sm">
            {localize(
              copyKind ? 'com_marketplace_uninstall_copy' : 'com_marketplace_uninstall_mcp',
            )}
          </p>
          {copyKind && (
            <div className="flex items-center gap-2">
              <Checkbox
                aria-labelledby="marketplace-delete-copy"
                checked={deleteCopy}
                onCheckedChange={(value) => setDeleteCopy(value === true)}
              />
              <Label id="marketplace-delete-copy">{localize('com_marketplace_delete_copy')}</Label>
            </div>
          )}
        </>
      ) : (
        <>
          <p className="text-text-secondary text-xs">{localize('com_marketplace_third_party')}</p>
          {version != null && (
            <details className="border-border-light rounded-xl border p-3">
              <summary className="text-text-primary cursor-pointer text-sm font-semibold">
                {localize('com_marketplace_install_content')}
              </summary>
              <div className="mt-3 flex max-h-[40vh] flex-col gap-4 overflow-y-auto">
                <Payload
                  kind={listing.kind}
                  payload={version.payload}
                  tools={version.approvedTools}
                />
              </div>
            </details>
          )}
          <section aria-labelledby="marketplace-install-caps">
            <h3
              id="marketplace-install-caps"
              className="text-text-primary mb-2 text-sm font-semibold"
            >
              {localize('com_marketplace_capabilities')}
            </h3>
            <Capabilities capabilities={version?.capabilities ?? []} />
          </section>
          {(version?.requires.length ?? 0) > 0 && (
            <section aria-labelledby="marketplace-install-deps">
              <h3
                id="marketplace-install-deps"
                className="text-text-primary mb-2 text-sm font-semibold"
              >
                {localize('com_marketplace_requires')}
              </h3>
              <Dependencies
                requires={version?.requires ?? []}
                requirements={status.data?.requirements}
              />
            </section>
          )}
        </>
      )}
    </div>
  );

  const wait = (
    <Alert
      variant={slow ? 'warning' : 'info'}
      icon={slow ? undefined : <Spinner className="size-4" />}
    >
      {localize(slow ? 'com_marketplace_install_slow' : 'com_marketplace_installing')}
    </Alert>
  );

  /** A failure while waiting (the status request failed) shows its error, not the spinner. */
  const body = waiting && !failed ? wait : content;

  return (
    <OGDialog open={open} onOpenChange={close}>
      <OGDialogTemplate
        className="max-w-lg"
        title={`${label}: ${listing.card.name}`}
        showCancelButton={!done && !(waiting && slow)}
        cancelDisabled={busy || (waiting && !stalled)}
        main={body}
        selection={
          done || (waiting && slow) ? (
            <Button onClick={() => close(false)}>{localize('com_ui_done')}</Button>
          ) : (
            <Button
              variant={intent === 'uninstall' ? 'destructive' : 'submit'}
              disabled={
                busy || (waiting && !stalled) || (intent !== 'uninstall' && version == null)
              }
              onClick={run}
            >
              {action}
            </Button>
          )
        }
      />
    </OGDialog>
  );
}
