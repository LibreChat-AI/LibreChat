import { useState, useId } from 'react';
import { isAxiosError } from 'axios';
import {
  Button,
  ErrorCard,
  Input,
  Label,
  Spinner,
  OGDialog,
  OGDialogTemplate,
} from '@librechat/client';
import {
  Tools,
  isGrantGroup,
  MAX_RUN_GRANT_ITEMS,
  createGrantItemReader,
} from 'librechat-data-provider';
import type { UseMutationResult, UseQueryResult } from '@tanstack/react-query';
import type { RunGrantView, ConfirmRunGrant } from 'librechat-data-provider';
import type { MutableRefObject, ReactNode } from 'react';
import type { TranslationKeys } from '~/hooks';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import GrantTools, { grantEnd, useGrantChoice } from './GrantTools';
import RenewalNote from './RenewalNote';
import { useLocalize } from '~/hooks';

const HOUR_MS = 3_600_000;
/** For what an item is, not for which server it is on. */
const readItem = createGrantItemReader();

/** Where a grant is read and written: a schedule's, or an API key's for one agent. */
export interface GrantSource {
  query: UseQueryResult<RunGrantView>;
  confirm: UseMutationResult<RunGrantView, unknown, ConfirmRunGrant>;
  revoke: UseMutationResult<void, unknown, string>;
}

/** The words that depend on what holds the grant. Everything else reads the same. */
export interface GrantCopy {
  title: TranslationKeys;
  boundary: TranslationKeys;
  /** Replaces the status line for a state, where the default speaks of schedules. */
  status?: Partial<Record<RunGrantView['state'], TranslationKeys>>;
  /** Replaces the notice that the subject's tools are refused until a grant is made. */
  required?: TranslationKeys;
  confirmed?: TranslationKeys;
}

const statusKeys = {
  missing: 'com_ui_schedule_consent_missing',
  active: 'com_ui_schedule_consent_active',
  expired: 'com_ui_schedule_consent_expired',
  revoked: 'com_ui_schedule_consent_revoked',
  changed: 'com_ui_schedule_consent_changed',
  unsupported: 'com_ui_schedule_consent_unsupported',
} as const;

const messageKeys = {
  error: 'com_ui_schedule_consent_error',
  limit: 'com_ui_schedule_consent_limit',
  revoked: 'com_ui_schedule_consent_revoked',
  success: 'com_ui_schedule_consent_confirmed',
} as const;

/** Why a confirmation was refused, where the server's code has words of its own. */
const refusal = (error: unknown): 'limit' | 'error' =>
  isAxiosError<{ code?: unknown }>(error) && error.response?.data?.code === 'consent_limit'
    ? 'limit'
    : 'error';

/**
 * The owner's view of one grant: which MCP servers and tools a run may use while nobody is
 * watching. `children` sits above the grant, for whatever picks its subject; `subjectKey`
 * names that subject, so choices made for one are never carried to the next.
 */
export default function GrantDialog({
  canConfirm = true,
  blocked = false,
  longest = false,
  listed = false,
  unticked = false,
  source,
  copy,
  name,
  children,
  subjectKey,
  onOpenChange,
  triggerRef,
}: {
  canConfirm?: boolean;
  /** The caller is editing settings that invalidate this grant. */
  blocked?: boolean;
  /**
   * Start the lifetime at the longest the operator allows, for a grant whose subject runs for
   * as long as it exists, like a schedule. Otherwise it starts at one hour.
   */
  longest?: boolean;
  /** The grant names its tools, so the whole agent is not offered. */
  listed?: boolean;
  unticked?: boolean;
  source: GrantSource;
  copy: GrantCopy;
  name: string;
  children?: ReactNode;
  subjectKey?: string;
  onOpenChange: (open: boolean) => void;
  triggerRef: MutableRefObject<HTMLButtonElement | null>;
}) {
  const localize = useLocalize();
  return (
    <OGDialog open onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <OGDialogTemplate
        title={localize(copy.title)}
        className="w-11/12 max-w-lg"
        main={
          <div className="space-y-4">
            <p className="text-text-primary text-sm">{name}</p>
            <p className="text-text-secondary text-sm">{localize(copy.boundary)}</p>
            {children}
            <Grant
              key={subjectKey}
              subjectKey={subjectKey}
              canConfirm={canConfirm}
              blocked={blocked}
              longest={longest}
              listed={listed}
              unticked={unticked}
              source={source}
              copy={copy}
            />
          </div>
        }
      />
    </OGDialog>
  );
}

/** One subject's grant and the owner's choices for it. */
function Grant({
  subjectKey,
  canConfirm,
  blocked,
  longest,
  listed,
  unticked,
  source,
  copy,
}: {
  subjectKey?: string;
  canConfirm: boolean;
  blocked: boolean;
  longest: boolean;
  listed: boolean;
  unticked: boolean;
  source: GrantSource;
  copy: GrantCopy;
}) {
  const localize = useLocalize();
  const inputId = useId();
  const { query, confirm, revoke } = source;
  const loadFailure = useQueryFailure(query, subjectKey);
  /** Nothing has been asked for yet: the subject is still being chosen. */
  const idle = query.fetchStatus === 'idle' && query.data == null && loadFailure == null;
  /** Null until the owner types one. `longest` starts at the most the operator allows. */
  const [typed, setHours] = useState<number | null>(null);
  const hours = typed ?? (longest ? query.data?.offer?.maxLifetimeHours : undefined) ?? 1;
  const [message, setMessage] = useState<keyof typeof messageKeys | null>(null);
  const busy = blocked || confirm.isLoading || revoke.isLoading || query.isFetching;
  const data: RunGrantView | undefined = query.data;
  /** Something to choose: an offer can also say that there is nothing, which is only shown. */
  const offered =
    data?.offer != null &&
    (data.offer.everything === true || data.targets.length > 0 || data.tools.offered.length > 0);
  const choosing = canConfirm && offered;
  /** A server that could not be asked is not the same as an agent with nothing to allow. */
  const bare =
    data?.offer != null && !offered && !data.tools.unread?.length && !data.tools.unclear?.length;
  const shown = data?.state === 'missing' && bare ? 'unsupported' : data?.state;
  const state = useGrantChoice(data, listed, unticked);
  /** There is a grant to take back. */
  const held = Boolean(data?.revision) && data?.state !== 'revoked';
  /**
   * Where a grant names its tools, one that still holds a whole server or all skills ends no
   * later than the grant it replaces, however many hours are asked for.
   */
  const heldUntilMs =
    listed && state.other.some((item) => isGrantGroup(readItem(item))) ? data?.expiresAtMs : null;
  const cutAtMs =
    heldUntilMs != null && heldUntilMs < Date.now() + hours * HOUR_MS ? heldUntilMs : null;
  const needsCode =
    data?.codeWorkspaces != null && !state.everything && !state.other.includes(Tools.execute_code);
  const commit = () => {
    if (busy || !data?.offer || !state.some || needsCode) return;
    setMessage(null);
    confirm.mutate(
      {
        offerDigest: data.offer.digest,
        ...(data.offer.workspaceDigest && { workspaceDigest: data.offer.workspaceDigest }),
        expectedRevision: data.revision,
        lifetimeHours: hours,
        ...state.request,
      },
      {
        onSuccess: () => {
          state.reset();
          setMessage('success');
        },
        onError: (error) => setMessage(refusal(error)),
      },
    );
  };
  const withdraw = () => {
    if (busy || !data?.revision) return;
    setMessage(null);
    revoke.mutate(data.revision, {
      onSuccess: () => setMessage('revoked'),
      onError: () => setMessage('error'),
    });
  };
  return (
    <>
      {!idle && query.isLoading && loadFailure == null && <Spinner />}
      {loadFailure != null && (
        <ErrorCard
          inline
          message={localize('com_ui_schedule_consent_load_error')}
          manualRetryFailed={loadFailure.manualRetryFailed}
          action={retryAction(loadFailure, localize('com_ui_retry'))}
        />
      )}
      {data && shown && (
        <>
          <p role="status" className="text-sm">
            {localize(copy.status?.[shown] ?? statusKeys[shown])}
          </p>
          {data.required && !(listed && shown === 'unsupported') && (
            <p className="text-status-warning text-sm">
              {localize(copy.required ?? 'com_ui_schedule_consent_required')}
            </p>
          )}
          {data.requireAfterMs != null && (
            <p className="text-text-secondary text-sm">
              {localize('com_ui_schedule_consent_required_after', {
                time: new Date(data.requireAfterMs).toLocaleString(),
              })}
            </p>
          )}
          {data.expiresAtMs != null && (
            <p className="text-text-secondary text-sm">{grantEnd(data.expiresAtMs, localize)}</p>
          )}
          {data.codeWorkspaces?.length ? (
            <p className="text-text-secondary text-sm">
              {localize('com_ui_events_workspaces')}:{' '}
              {data.codeWorkspaces
                .map(({ workspaceId, additionalWorkspaceIds }) =>
                  [workspaceId, ...(additionalWorkspaceIds ?? [])].join(', '),
                )
                .join('; ')}
            </p>
          ) : null}
          <GrantTools data={data} choosing={choosing} state={state} busy={busy} />
          {choosing && data.offer && (
            <>
              <Label variant="field" htmlFor={inputId}>
                {localize('com_ui_schedule_consent_hours')}
              </Label>
              <Input
                id={inputId}
                type="number"
                min={1}
                max={data.offer.maxLifetimeHours}
                value={hours}
                disabled={busy}
                aria-describedby={`${inputId}-renewal`}
                onChange={(event) => setHours(Number(event.target.value))}
              />
              {cutAtMs != null && (
                <p role="status" className="text-text-secondary text-xs">
                  {grantEnd(cutAtMs, localize)}
                </p>
              )}
              {/* Signing in renews no grant that still holds a whole group. */}
              {heldUntilMs == null && (
                <RenewalNote id={`${inputId}-renewal`} hours={hours} offer={data.offer} />
              )}
              {needsCode && (
                <p className="text-text-secondary text-xs">
                  {localize('com_ui_schedule_workspaces_code_required')}
                </p>
              )}
              {!state.some && (
                <p className="text-text-secondary text-xs">
                  {localize('com_ui_schedule_consent_none_selected')}
                </p>
              )}
            </>
          )}
          {(choosing || held) && (
            <div className="flex flex-wrap gap-2">
              {choosing && data.offer && (
                <Button
                  size="compact"
                  variant="submit"
                  onClick={commit}
                  disabled={
                    busy ||
                    !state.some ||
                    needsCode ||
                    !Number.isInteger(hours) ||
                    hours < 1 ||
                    hours > data.offer.maxLifetimeHours
                  }
                >
                  {localize('com_ui_schedule_consent_confirm')}
                </Button>
              )}
              {held && (
                <Button size="compact" variant="outline" disabled={busy} onClick={withdraw}>
                  {localize('com_ui_schedule_consent_revoke')}
                </Button>
              )}
            </div>
          )}
        </>
      )}
      {message && (
        <p
          role={message === 'error' || message === 'limit' ? 'alert' : 'status'}
          className="text-sm"
        >
          {localize(
            message === 'success' && copy.confirmed ? copy.confirmed : messageKeys[message],
            message === 'limit' ? { max: MAX_RUN_GRANT_ITEMS } : undefined,
          )}
        </p>
      )}
    </>
  );
}
