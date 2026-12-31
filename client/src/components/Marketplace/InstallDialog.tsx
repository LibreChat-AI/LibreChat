import { useEffect, useId, useRef, useState } from 'react';
import { v4 as uuid } from 'uuid';
import { useQueryClient } from '@tanstack/react-query';
import { QueryKeys, isListingKind, ListingErrorCodes } from 'librechat-data-provider';
import {
  Alert,
  Button,
  Checkbox,
  ErrorCard,
  InfoHoverCard,
  Label,
  OGDialog,
  Spinner,
} from '@librechat/client';
import type { TListingDetail, TListingInstall, TListingSummary } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import {
  useListingInstallQuery,
  useInstallListingMutation,
  useUninstallListingMutation,
  useUpdateListingInstallMutation,
} from '~/data-provider';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import { Payload, Section, Disclosure } from './Review/Content';
import Denied, { lacking, useMayCreate } from './Rights';
import { useRefresh } from '~/components/ui/Refresh';
import { errorCode, errorKey, KINDS } from './meta';
import Dependencies from './Dependencies';
import Capabilities from './Capabilities';
import { useLocalize } from '~/hooks';
import Connect from './Connect';
import Dialog from './Dialog';
import TurnOn from './TurnOn';

const LABELS = {
  install: 'com_marketplace_install',
  update: 'com_marketplace_update',
  uninstall: 'com_marketplace_uninstall',
} as const;

const RETRY = {
  install: 'com_marketplace_retry_install',
  update: 'com_marketplace_retry_update',
  uninstall: 'com_marketplace_retry_uninstall',
} as const;

/** How often a pending install is asked about, and how long before the dialog stops waiting. */
const POLL_MS = 2000;
const GIVE_UP_MS = 60000;

export type Intent = 'install' | 'update' | 'uninstall';

interface Props {
  listing: TListingSummary;
  detail: TListingDetail;
  /** Keep it set after the dialog closes: the content stays through the close animation. */
  intent: Intent;
  /** Whether the dialog is showing; flipping it to false keeps the last content mounted. */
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
  const [failure, setFailure] = useState<TListingInstall['error']>();
  const [removed, setRemoved] = useState(false);
  /** The uninstall asked to delete the copy, and the copy stayed (the right to delete it was gone). */
  const [kept, setKept] = useState(false);
  const [deleteCopy, setDeleteCopy] = useState(false);
  const [wasOpen, setWasOpen] = useState(open);
  const copyId = useId();
  /** Counts attempts and reopenings: a result that finds it moved on belongs to a dialog since reset. */
  const attempt = useRef(0);
  /** Sent with every try of one install, so a retry after a lost response makes no second copy. */
  const key = useRef(uuid());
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
  const scope = `${listing.id}:${open}`;
  const statusFailure = useQueryFailure(status, scope);
  const recheck = useRefresh(
    {
      isError: false,
      isFetching: status.isFetching,
      refetch: () => status.refetch({ cancelRefetch: false }),
    },
    scope,
    { quiet: true },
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
  /* A takedown can move the install here while the dialog polls; it is neither success nor usable. */
  const unavailable = result?.state === 'disabled' || result?.state === 'orphaned';
  /** A settled row whose copy is gone (deleted meanwhile) is not a success. */
  const missing = result != null && result.installed === false && !waiting && !unavailable;
  const done =
    removed ||
    (result != null && result.state !== 'failed' && !unavailable && !waiting && !missing);
  /** A status read that failed while waiting: the install may still run, so only a re-read is offered. */
  const stalled = waiting && statusFailure != null;
  /** An attempt known to have failed, the only case that offers to run it again. */
  const failed = failure != null || result?.state === 'failed' || missing || gone;
  const { may, readAt } = useMayCreate();
  /** The code this attempt ended with; an earlier row's code no longer counts once it has one. */
  const error = failure ?? result?.error;
  const ended = error?.code;
  /** The server refused this attempt for the role's rights: running it again cannot help. */
  const refused = ended === ListingErrorCodes.KIND_FORBIDDEN;
  const refusedKind = (refused && error?.kind) || listing.kind;
  const [refusedAt, setRefusedAt] = useState(0);
  /** Until the role is read again, the refusal is the newest word on it. */
  const barred = refused && (refusedAt === 0 || readAt < refusedAt);
  const unmet = intent === 'uninstall' ? [] : lacking(may, listing.kind, status.data?.requirements);
  /** The alert names the refused kind, so the note below keeps to the other missing rights. */
  const denied = refused ? unmet.filter((kind) => kind !== refusedKind) : unmet;
  const reason: TranslationKeys =
    intent === 'uninstall' ? 'com_marketplace_no_delete_copy' : KINDS[refusedKind].denied;
  /** A requirement the server confirmed as unavailable; a failed status read confirms nothing. */
  const missed =
    intent === 'uninstall' || statusFailure != null
      ? []
      : (status.data?.requirements ?? []).filter((item) => item.state === 'unavailable');
  const blocked = missed.length > 0;
  /** Unavailable for another reason than the role's rights, so checking again can help. */
  const broken = missed.some(
    (item) => item.forbidden === false || !isListingKind(item.kind) || may(item.kind),
  );
  const incomplete =
    intent !== 'uninstall' &&
    version?.requires.some(
      (dep) =>
        !status.data?.requirements?.some(
          (item) => item.listingId === dep.listingId && item.versionId,
        ),
    );
  const retryPreview = !blocked && incomplete && !status.isFetching;
  /* Cancelling an unfinished install removes what it made, so there is no copy to choose over. */
  const removable = listing.kind !== 'mcpServer' && status.data?.state !== 'pending';
  const copyKind = listing.kind !== 'mcpServer';
  const allowed = may(refusedKind);
  const [wasAllowed, setWasAllowed] = useState(allowed);
  /** Deleting a copy takes the same right as creating one; uninstalling and keeping it does not. */
  const deletable = allowed && !barred;
  const deleting = removable && deleteCopy && deletable;

  /* A right given back after a refusal clears it, so the action is offered again. */
  if (allowed !== wasAllowed) {
    setWasAllowed(allowed);
    if (allowed && refused) {
      setFailure(undefined);
      setStarted(null);
    }
  }

  /* The box is never left ticked behind a disabled control, to come back ticked with the right. */
  useEffect(() => {
    if (!deletable) {
      setDeleteCopy(false);
    }
  }, [deletable]);

  useEffect(() => {
    setRefusedAt(refused ? Date.now() : 0);
    if (refused) {
      void queryClient.invalidateQueries([QueryKeys.roles]);
    }
  }, [refused, queryClient]);

  /* A reopened dialog starts clean, unless an attempt is still running. The state is kept through
     the close animation so the content does not change while it fades. */
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open && (!waiting || intent === 'uninstall')) {
      setStarted(null);
      setSlow(false);
      setSeen(false);
      setFailure(undefined);
      setRemoved(false);
      setKept(false);
      setDeleteCopy(false);
      key.current = uuid();
    }
  }
  /* An install still pending from before (a reload, or an attempt that ran while the dialog was
     closed) is followed rather than started again. */
  if (open && started == null && intent !== 'uninstall' && polled?.state === 'pending') {
    setStarted(polled);
    setSince(status.dataUpdatedAt);
    setSeen(true);
  }

  useEffect(() => {
    attempt.current += 1;
  }, [open]);

  useEffect(() => {
    if (!waiting) {
      return;
    }
    const timer = setTimeout(() => setSlow(true), GIVE_UP_MS);
    return () => clearTimeout(timer);
    /** Each attempt (a new `since`) gets its own full wait before it is called slow. */
  }, [waiting, since]);

  const run = async () => {
    const current = ++attempt.current;
    const stale = () => attempt.current !== current;
    setFailure(undefined);
    try {
      if (intent === 'uninstall') {
        const asked = deleting;
        const outcome = await uninstall.mutateAsync({
          id: listing.id,
          kind: listing.kind,
          deleteCopy: asked,
          targetId: status.data?.targetId,
        });
        if (stale()) {
          return;
        }
        setKept(asked && outcome.copy === 'kept');
        setRemoved(true);
        return;
      }
      /* Each dependency is applied at the version the dialog listed it at. */
      const dependencies = Object.fromEntries(
        (status.data?.requirements ?? []).flatMap((item) =>
          item.versionId ? [[item.listingId, item.versionId]] : [],
        ),
      );
      const next =
        intent === 'update'
          ? await update.mutateAsync({
              id: listing.id,
              kind: listing.kind,
              versionId,
              dependencies,
            })
          : await install.mutateAsync({
              id: listing.id,
              kind: listing.kind,
              versionId,
              dependencies,
              idempotencyKey: key.current,
            });
      /* The server answered: the next click is a new install. */
      key.current = uuid();
      if (stale()) {
        return;
      }
      /* Taken after the call: a status request already in flight when the user clicked can finish
         later still describing the previous attempt, so only a read after this one counts. */
      setSince(Date.now());
      setSlow(false);
      setSeen(false);
      void status.refetch();
      setStarted(next);
      if (next.state === 'failed') {
        setFailure(next.error ?? { code: '' });
      }
    } catch (error) {
      if (stale()) {
        return;
      }
      const code = errorCode(error) ?? '';
      /* A refusal is final; a timeout or a server error may have been accepted, so a retry keeps the key. */
      const { status, data } =
        (error as { response?: { status?: number; data?: { kind?: unknown } } }).response ?? {};
      if (status != null && status < 500) {
        key.current = uuid();
      }
      setFailure({ code, kind: isListingKind(data?.kind) ? data.kind : undefined });
      /** The listing moved on while the dialog was open: reload it so the new version is shown. */
      if (code === ListingErrorCodes.VERSION_CHANGED) {
        void queryClient.invalidateQueries([QueryKeys.listing]);
      }
    }
  };

  const close = () => onOpenChange(false);

  const name = listing.card.name;
  const target = version?.version;
  const from = started == null && !done ? status.data?.version : undefined;
  let title = `${localize(LABELS[intent])}: ${name}`;
  if (intent === 'uninstall') {
    title = localize('com_marketplace_title_uninstall', { 0: name });
  } else if (target != null && intent === 'install') {
    title = localize('com_marketplace_title_install', { 0: name, 1: String(target) });
  } else if (target != null && from != null) {
    title = localize('com_marketplace_title_update', {
      0: name,
      1: String(from),
      2: String(target),
    });
  } else if (target != null) {
    title = localize('com_marketplace_title_update_to', { 0: name, 1: String(target) });
  }
  const changelog = detail.versions?.find((item) => item.version === target)?.changelog;

  let label = localize(LABELS[intent]);
  /** An install still running is stopped rather than removed. */
  if (intent === 'uninstall' && status.data?.state === 'pending') {
    label = localize('com_marketplace_cancel_install');
  } else if (intent === 'uninstall' && copyKind) {
    label = localize(
      deleting ? 'com_marketplace_uninstall_delete' : 'com_marketplace_uninstall_keep',
    );
  }
  /** A retry is offered only where running the action again can work. */
  const action = failed && !refused && denied.length === 0 ? localize(RETRY[intent]) : label;
  const working = !stalled && (waiting || (busy && intent !== 'uninstall'));

  let doneKey: TranslationKeys = 'com_marketplace_done';
  if (removed) {
    doneKey = 'com_marketplace_uninstalled';
  } else if (listing.kind === 'skill') {
    doneKey = 'com_marketplace_skill_installed';
  }

  const content = done ? (
    <div className="flex flex-col gap-3" aria-live="polite">
      <Alert variant="success">{localize(doneKey)}</Alert>
      {kept && <Alert variant="warning">{localize('com_marketplace_uninstall_kept')}</Alert>}
      {result?.state === 'needs_auth' && (
        <Connect
          serverName={result.serverName ?? polled?.serverName}
          agentSetup={result.agentSetup ?? polled?.agentSetup}
        />
      )}
      {listing.kind === 'skill' && result?.targetId != null && <TurnOn skillId={result.targetId} />}
    </div>
  ) : (
    <div className="flex flex-col gap-5">
      {failed && <Alert variant="error">{localize(refused ? reason : errorKey(ended))}</Alert>}
      {unavailable && !failed && (
        <Alert variant="error">{localize('com_marketplace_error_removed')}</Alert>
      )}
      {intent === 'uninstall' ? (
        <>
          {removable && (
            <div className="flex flex-col gap-1">
              <div className="flex items-center gap-2">
                <Checkbox
                  id={copyId}
                  aria-labelledby={`${copyId}-label`}
                  checked={deleting}
                  disabled={!deletable}
                  onCheckedChange={(value) => setDeleteCopy(value === true)}
                />
                <Label id={`${copyId}-label`} htmlFor={copyId}>
                  {localize('com_marketplace_delete_copy')}
                </Label>
                <InfoHoverCard icon="info" text={localize('com_marketplace_uninstall_copy')} />
              </div>
              {!allowed && !refused && (
                <p role="note" className="text-text-secondary text-sm">
                  {localize('com_marketplace_no_delete_copy')}
                </p>
              )}
            </div>
          )}
        </>
      ) : (
        <>
          <div className="text-text-secondary flex items-center gap-1.5 text-xs">
            <span>{localize('com_marketplace_third_party_label')}</span>
            <InfoHoverCard icon="info" text={localize('com_marketplace_third_party')} />
          </div>
          {intent === 'update' && changelog && (
            <Section title={localize('com_marketplace_changelog')}>
              <p className="text-text-primary text-sm break-words">{changelog}</p>
            </Section>
          )}
          {intent === 'update' && listing.kind === 'skill' && (
            <Alert variant="warning">{localize('com_marketplace_update_removes_files')}</Alert>
          )}
          <Section title={localize('com_marketplace_capabilities')}>
            <Capabilities capabilities={version?.capabilities ?? []} />
          </Section>
          {(version?.requires.length ?? 0) > 0 && (
            <Section title={localize('com_marketplace_requires')}>
              <div className="flex flex-col gap-3">
                <Dependencies
                  requires={version?.requires ?? []}
                  requirements={status.data?.requirements}
                />
                {broken && (
                  <ErrorCard
                    variant="warning"
                    message={localize('com_marketplace_blocked')}
                    action={{
                      label: localize('com_marketplace_check_status'),
                      'aria-busy': recheck.busy,
                      onClick: recheck.run,
                    }}
                  />
                )}
                {!broken && incomplete && statusFailure != null && (
                  <ErrorCard
                    message={localize('com_marketplace_error_install_status')}
                    manualRetryFailed={statusFailure.manualRetryFailed}
                    action={retryAction(statusFailure, localize('com_marketplace_check_status'))}
                  />
                )}
                {!broken && statusFailure == null && retryPreview && (
                  <ErrorCard
                    variant="warning"
                    message={localize('com_marketplace_status_unread')}
                    action={{
                      label: localize('com_marketplace_check_status'),
                      'aria-busy': recheck.busy,
                      onClick: recheck.run,
                    }}
                  />
                )}
              </div>
            </Section>
          )}
          {version != null && (
            <Disclosure title={localize('com_marketplace_install_content')}>
              <div className="flex flex-col gap-4">
                <Payload
                  kind={listing.kind}
                  payload={version.payload}
                  tools={version.approvedTools}
                  summary={listing.card.summary}
                  nested
                />
              </div>
            </Disclosure>
          )}
          <Denied kinds={denied} />
        </>
      )}
    </div>
  );

  const progress = (
    <Alert
      role="status"
      variant={slow ? 'warning' : 'info'}
      icon={slow ? undefined : <Spinner className="size-4" />}
    >
      {localize(slow ? 'com_marketplace_install_slow' : 'com_marketplace_installing')}
    </Alert>
  );

  const unread = (
    <ErrorCard
      variant="warning"
      message={localize('com_marketplace_status_unread')}
      manualRetryFailed={statusFailure?.manualRetryFailed}
      action={retryAction(statusFailure, localize('com_marketplace_check_status'))}
    />
  );

  let body = content;
  if (stalled) {
    body = unread;
  } else if (working) {
    body = progress;
  }

  const closer = (
    <Button variant="outline" onClick={close}>
      {localize('com_ui_close')}
    </Button>
  );
  /** This dialog is the uninstall confirmation, so its action is the solid destructive one. */
  const variant: 'submit' | 'destructive' = intent === 'uninstall' ? 'destructive' : 'submit';
  let selection = (
    <Button
      variant={variant}
      disabled={
        busy ||
        blocked ||
        incomplete ||
        unmet.length > 0 ||
        (barred && intent !== 'uninstall') ||
        (intent !== 'uninstall' && version == null)
      }
      onClick={run}
    >
      {action}
    </Button>
  );
  if (done) {
    selection = <Button onClick={close}>{localize('com_ui_done')}</Button>;
  } else if (working || stalled) {
    selection = closer;
  }

  return (
    <OGDialog open={open} onOpenChange={onOpenChange}>
      <Dialog
        title={title}
        showCancelButton={!done && !stalled && !working}
        main={body}
        selection={selection}
      />
    </OGDialog>
  );
}
