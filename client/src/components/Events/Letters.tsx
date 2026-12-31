import { useEffect, useMemo, useRef, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { useTranslation } from 'react-i18next';
import { Mail, Ellipsis, RotateCcw, Trash } from 'lucide-react';
import {
  EmptyState,
  Chip,
  Alert,
  Label,
  Button,
  OGDialog,
  ErrorCard,
  DropdownPopup,
  OGDialogTemplate,
} from '@librechat/client';
import type { AgentEventType, DeadLetter, EventSetupAccess } from 'librechat-data-provider';
import type { MutableRefObject } from 'react';
import { useEventDeadLetterMutations, useEventDeadLetters } from '~/data-provider/Events';
import { eventLabels } from '~/components/SidePanel/Agents/Events/labels';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import { getMessageTimestamp, rowActionClasses } from '~/utils';
import { setupErrorLabel } from './errors';
import { useLocalize } from '~/hooks';

const PAGE = 10;

/**
 * Deliveries the trigger queue gave up on, for whoever holds the events grants: the list with
 * `read:events`, and requeueing or dismissing with `manage:events`. Only the server's stable
 * failure code is shown; a delivery's input, result and failure text never leave the server.
 */
export default function Letters({
  access,
  hour12,
}: {
  access: EventSetupAccess;
  /** The reader's clock preference, resolved by the host: this feature reads no app store. */
  hour12: boolean;
}) {
  const localize = useLocalize();
  const [offset, setOffset] = useState(0);
  const list = useEventDeadLetters({ limit: PAGE, offset }, access.read);
  const listFailure = useQueryFailure(list, String(offset));
  const { requeue, dismiss } = useEventDeadLetterMutations();
  const [done, setDone] = useState<'requeued' | 'dismissed' | null>(null);
  const failure: unknown = requeue.error ?? dismiss.error;
  const page = list.data;
  const letters = page?.letters ?? [];

  // Another reader can requeue or dismiss rows while this page is open, so a refreshed total
  // can end before this offset; step back to the last page that still holds rows. Only a
  // finished read of this very page counts: a page kept from before, or a cached total that is
  // being read again, can be older than the queue and would undo a valid move forward.
  const settled = page != null && page.offset === offset && !list.isFetching;
  useEffect(() => {
    if (!settled || page == null || offset === 0 || offset < page.total) {
      return;
    }
    setOffset(Math.max(0, Math.floor((page.total - 1) / PAGE) * PAGE));
  }, [settled, page, offset]);

  if (!access.read) {
    return null;
  }
  const act = (action: 'requeued' | 'dismissed', id: string, close: () => void) => {
    setDone(null);
    const mutation = action === 'requeued' ? requeue : dismiss;
    (action === 'requeued' ? dismiss : requeue).reset();
    mutation.mutate(id, {
      onSuccess: () => {
        setDone(action);
        // The page a letter left may be empty now; fall back to the one before it.
        if (letters.length === 1 && offset > 0) {
          setOffset(Math.max(0, offset - PAGE));
        }
      },
      onSettled: close,
    });
  };

  return (
    <section aria-label={localize('com_ui_events_dead_title')} className="flex flex-col gap-2">
      <h3 className="text-text-secondary text-2xs font-medium tracking-wide uppercase">
        {localize('com_ui_events_dead_title')}
      </h3>
      <p className="text-text-secondary text-xs">{localize('com_ui_events_dead_description')}</p>
      {list.isLoading && !listFailure && (
        <p role="status" className="text-text-secondary text-sm">
          {localize('com_ui_events_dead_loading')}
        </p>
      )}
      {listFailure && (
        <ErrorCard
          message={localize('com_ui_events_dead_error')}
          manualRetryFailed={listFailure.manualRetryFailed}
          action={retryAction(listFailure, localize('com_ui_retry'))}
        />
      )}
      {page != null && page.total === 0 && (
        <EmptyState icon={Mail} title={localize('com_ui_events_dead_empty')} />
      )}
      {letters.length > 0 && (
        <ul className="flex flex-col gap-0.5">
          {letters.map((letter) => (
            <Row
              key={letter.id}
              letter={letter}
              canManage={access.manage}
              busy={requeue.isLoading || dismiss.isLoading}
              onAct={(action, close) => act(action, letter.id, close)}
              hour12={hour12}
            />
          ))}
        </ul>
      )}
      {done != null && (
        <p role="status" className="text-text-secondary text-xs">
          {localize(
            done === 'requeued' ? 'com_ui_events_dead_requeued' : 'com_ui_events_dead_dismissed',
          )}
        </p>
      )}
      {failure != null && <Alert variant="error">{localize(setupErrorLabel(failure))}</Alert>}
      {(offset > 0 || (page != null && page.total > PAGE)) && (
        <div className="flex items-center justify-between gap-2">
          {page != null ? (
            <p className="text-text-secondary text-xs">
              {localize('com_ui_events_dead_range', {
                0: offset + 1,
                1: offset + letters.length,
                2: page.total,
              })}
            </p>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={offset === 0 || list.isFetching}
              onClick={() => setOffset(Math.max(0, offset - PAGE))}
            >
              {localize('com_ui_prev')}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={page == null || offset + PAGE >= page.total || list.isFetching}
              onClick={() => setOffset(offset + PAGE)}
            >
              {localize('com_ui_next')}
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}

/** One failed delivery: what it was for, why and when it was given up on, and what can be done. */
function Row({
  letter,
  canManage,
  busy,
  onAct,
  hour12,
}: {
  letter: DeadLetter;
  canManage: boolean;
  busy: boolean;
  onAct: (action: 'requeued' | 'dismissed', close: () => void) => void;
  hour12: boolean;
}) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const [menuOpen, setMenuOpen] = useState(false);
  const [asking, setAsking] = useState<'requeued' | 'dismissed' | null>(null);
  const requeueRef = useRef<HTMLButtonElement | null>(null);
  const dismissRef = useRef<HTMLButtonElement | null>(null);
  const name =
    letter.event != null && letter.event in eventLabels
      ? localize(eventLabels[letter.event as AgentEventType])
      : (letter.event ?? letter.source ?? localize('com_ui_events_dead_unknown'));
  const died = getMessageTimestamp(letter.diedAt ?? letter.createdAt, i18n.language, hour12);

  const items = useMemo(
    () => [
      ...(letter.requeueable
        ? [
            {
              label: localize('com_ui_events_dead_requeue'),
              onClick: () => setAsking('requeued'),
              icon: <RotateCcw className="icon-sm text-text-primary me-2" aria-hidden="true" />,
              ariaHasPopup: 'dialog' as const,
              hideOnClick: false,
              ref: requeueRef,
              render: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
                <button {...props} />
              ),
            },
          ]
        : []),
      ...(letter.dismissable
        ? [
            {
              label: localize('com_ui_events_dead_dismiss'),
              onClick: () => setAsking('dismissed'),
              icon: <Trash className="icon-sm text-text-primary me-2" aria-hidden="true" />,
              ariaHasPopup: 'dialog' as const,
              hideOnClick: false,
              ref: dismissRef,
              render: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
                <button {...props} />
              ),
            },
          ]
        : []),
    ],
    [localize, letter.requeueable, letter.dismissable],
  );

  return (
    <li
      data-testid="event-dead-letter"
      className="group hover:bg-surface-secondary flex items-center gap-2 rounded-lg px-2 py-1.5"
    >
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="text-text-primary truncate text-sm font-medium" title={name}>
          {name}
        </span>
        <span className="text-text-secondary flex items-baseline gap-1.5 text-xs">
          <span className="min-w-0 flex-1 truncate" title={letter.agentId}>
            {localize('com_ui_events_dead_attempts', { 0: letter.attempts })}
            {letter.agentId != null && ` · ${letter.agentId}`}
          </span>
          {died != null && (
            <time dateTime={died.iso} title={died.absolute} className="shrink-0 whitespace-nowrap">
              {died.relative}
            </time>
          )}
        </span>
      </div>
      <Chip tone="error">{letter.code}</Chip>
      {canManage && items.length > 0 && (
        <>
          <DropdownPopup
            portal={true}
            menuId={`event-dead-menu-${letter.id}`}
            focusLoop={true}
            className="z-[125]"
            unmountOnHide={true}
            isOpen={menuOpen}
            setIsOpen={setMenuOpen}
            trigger={
              <Ariakit.MenuButton
                aria-label={`${localize('com_ui_events_dead_options')}: ${name}`}
                className={rowActionClasses({ open: menuOpen })}
              >
                <Ellipsis className="size-4" aria-hidden={true} />
              </Ariakit.MenuButton>
            }
            items={items}
          />
          <Ask
            action={asking}
            busy={busy}
            onOpenChange={(open) => !open && setAsking(null)}
            onConfirm={() => asking != null && onAct(asking, () => setAsking(null))}
            triggerRef={asking === 'dismissed' ? dismissRef : requeueRef}
          />
        </>
      )}
    </li>
  );
}

/** Asks before a delivery runs again as its owner, or is dropped for good. */
function Ask({
  action,
  busy,
  onOpenChange,
  onConfirm,
  triggerRef,
}: {
  action: 'requeued' | 'dismissed' | null;
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
  triggerRef: MutableRefObject<HTMLButtonElement | null>;
}) {
  const localize = useLocalize();
  const dismissing = action === 'dismissed';
  return (
    <OGDialog open={action != null} onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <OGDialogTemplate
        showCloseButton={false}
        title={localize(dismissing ? 'com_ui_events_dead_dismiss' : 'com_ui_events_dead_requeue')}
        className="w-11/12 max-w-lg"
        main={
          <Label className="text-start text-sm font-medium">
            {localize(
              dismissing
                ? 'com_ui_events_dead_dismiss_confirm'
                : 'com_ui_events_dead_requeue_confirm',
            )}
          </Label>
        }
        selection={{
          selectHandler: onConfirm,
          isLoading: busy,
          selectClasses: dismissing
            ? 'bg-surface-destructive text-text-on-status hover:bg-surface-destructive-hover'
            : undefined,
          selectText: localize(
            dismissing ? 'com_ui_events_dead_dismiss' : 'com_ui_events_dead_requeue',
          ),
        }}
      />
    </OGDialog>
  );
}
