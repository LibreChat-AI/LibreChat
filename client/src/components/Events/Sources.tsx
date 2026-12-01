import { useId, useMemo, useRef, useState } from 'react';
import copy from 'copy-to-clipboard';
import * as Ariakit from '@ariakit/react';
import { CONNECTION_NAME_MAX_LENGTH } from 'librechat-data-provider';
import { Check, Copy, Ellipsis, KeyRound, Trash, Undo2 } from 'lucide-react';
import {
  Chip,
  Alert,
  Input,
  Label,
  Button,
  Spinner,
  OGDialog,
  DropdownPopup,
  OGDialogTemplate,
} from '@librechat/client';
import type { EventSetupAccess, EventSourceSecret, EventSource } from 'librechat-data-provider';
import type { MutableRefObject } from 'react';
import type { TranslationKeys } from '~/hooks';
import { useEventSourceMutations, useEventSources } from '~/data-provider/Events';
import { setupErrorLabel } from './errors';
import { rowActionClasses } from '~/utils';
import Share, { Owner } from './Share';
import { useLocalize } from '~/hooks';
import Remove from './Remove';

/**
 * The tenant's webhook sources: a sender posts signed deliveries to each one's address. Whoever
 * holds `read:events` sees them; whoever holds `manage:events` adds one, gives it a new secret,
 * retires its older secret or removes it. A secret is shown once, in the answer to the request
 * that made it, and is gone from the page once dismissed.
 */
export default function Sources({ access }: { access: EventSetupAccess }) {
  const localize = useLocalize();
  const id = useId();
  const lists = access.read || access.use === true;
  const list = useEventSources(lists);
  const { create, rotate, retire, remove, forget } = useEventSourceMutations();
  const [name, setName] = useState('');
  const sources = list.data?.sources ?? [];
  const full = list.data?.limit != null && sources.length >= list.data.limit;
  /** Whether another source can be added now: events are on and the workspace has room. */
  const addable = list.data?.configured === true && !full;
  const shown: EventSourceSecret | undefined = create.data ?? rotate.data;
  /**
   * Creating and rotating each return a secret that is shown once. Only one may be in flight, so
   * starting one never drops the other's answer before it has been shown.
   */
  const minting = create.isLoading || rotate.isLoading;
  const failure: unknown = create.error ?? rotate.error ?? retire.error ?? remove.error;

  const add = () => {
    const trimmed = name.trim();
    if (trimmed === '' || minting) return;
    // One secret is on the page at a time: a new one replaces whatever was shown.
    forget();
    create.mutate({ name: trimmed }, { onSuccess: () => setName('') });
  };

  if (!lists) {
    return null;
  }
  return (
    <section aria-labelledby={`${id}-title`} className="flex flex-col gap-3">
      <div>
        <h3
          id={`${id}-title`}
          className="text-text-secondary text-2xs font-medium tracking-wide uppercase"
        >
          {localize('com_ui_events_sources')}
        </h3>
        <p className="text-text-secondary text-xs">
          {localize('com_ui_events_sources_description')}
        </p>
      </div>
      {list.isLoading && (
        <p role="status" className="text-text-secondary text-sm">
          {localize('com_ui_events_sources_loading')}
        </p>
      )}
      {list.isError && (
        <div className="flex flex-col items-start gap-2">
          <Alert variant="error">{localize('com_ui_events_sources_error')}</Alert>
          <Button
            type="button"
            variant="outline"
            disabled={list.isFetching}
            onClick={() => void list.refetch()}
          >
            {localize('com_ui_retry')}
          </Button>
        </div>
      )}
      {list.data != null && sources.length === 0 && (
        <p className="text-text-secondary text-sm">{localize('com_ui_events_sources_empty')}</p>
      )}
      {sources.length > 0 && (
        <ul className="flex flex-col gap-0.5">
          {sources.map((source) => (
            <Row
              key={source.id}
              source={source}
              canManage={access.manage}
              busy={minting || retire.isLoading || remove.isLoading}
              onRotate={(done) => {
                forget();
                rotate.mutate(source.id, { onSettled: done });
              }}
              onRetire={(done) => retire.mutate(source.id, { onSettled: done })}
              onRemove={(done) => remove.mutate(source.id, { onSuccess: done })}
            />
          ))}
        </ul>
      )}
      {shown != null && <Reveal shown={shown} onDismiss={forget} />}
      {failure != null && <Alert variant="error">{localize(setupErrorLabel(failure))}</Alert>}
      {access.manage && list.data != null && (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            // A submit carries through the portal to any form around the dialog.
            event.stopPropagation();
            add();
          }}
        >
          <Label htmlFor={`${id}-name`} className="text-xs">
            {localize('com_ui_events_source_name')}
          </Label>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              id={`${id}-name`}
              value={name}
              maxLength={CONNECTION_NAME_MAX_LENGTH}
              className="min-w-0 flex-1"
              disabled={!addable}
              onChange={(event) => setName(event.target.value)}
            />
            <Button type="submit" disabled={!addable || name.trim() === '' || minting}>
              {create.isLoading ? (
                <Spinner className="size-4" />
              ) : (
                localize('com_ui_events_source_add')
              )}
            </Button>
          </div>
          {!list.data.configured && (
            <p className="text-text-secondary text-xs">
              {localize('com_ui_events_sources_unconfigured')}
            </p>
          )}
          {full && (
            <p className="text-text-secondary text-xs">
              {localize('com_ui_events_sources_full', { 0: list.data.limit ?? 0 })}
            </p>
          )}
        </form>
      )}
    </section>
  );
}

/** A source's address and the secret just made for it, shown once with a way to copy each. */
function Reveal({ shown, onDismiss }: { shown: EventSourceSecret; onDismiss: () => void }) {
  const localize = useLocalize();
  const id = useId();
  return (
    <div
      role="region"
      aria-labelledby={`${id}-title`}
      className="border-border-medium flex flex-col gap-2 rounded-lg border p-3"
    >
      <p id={`${id}-title`} className="text-text-primary text-sm font-medium">
        {localize('com_ui_events_source_secret_title', { 0: shown.source.name })}
      </p>
      <Alert variant="warning">{localize('com_ui_events_source_secret_once')}</Alert>
      <Field label="com_ui_events_source_url" value={shown.source.url} />
      <Field label="com_ui_events_source_secret" value={shown.secret} />
      <div>
        <Button type="button" variant="outline" onClick={onDismiss}>
          {localize('com_ui_events_source_secret_done')}
        </Button>
      </div>
    </div>
  );
}

/** One value to hand to the sender, with a button that copies it. */
function Field({ label, value }: { label: TranslationKeys; value: string }) {
  const localize = useLocalize();
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex flex-col gap-1 text-xs">
      <span className="text-text-secondary font-medium">{localize(label)}</span>
      <div className="flex items-start gap-2">
        <code className="text-text-primary min-w-0 flex-1 break-all">{value}</code>
        <Button
          type="button"
          size="xs"
          variant="outline"
          aria-label={`${localize('com_ui_copy')}: ${localize(label)}`}
          onClick={() => setCopied(copy(value, { format: 'text/plain' }))}
        >
          {copied ? (
            <Check className="size-3.5" aria-hidden="true" />
          ) : (
            <Copy className="size-3.5" aria-hidden="true" />
          )}
        </Button>
        <span aria-live="polite" className="sr-only">
          {copied ? localize('com_ui_copied') : ''}
        </span>
      </div>
    </div>
  );
}

/** Asks before a source's secret changes: what the sender has to do, and what stops meanwhile. */
function Confirm({
  open,
  title,
  body,
  action,
  onOpenChange,
  onConfirm,
  triggerRef,
}: {
  open: boolean;
  title: string;
  body: string;
  action: string;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
  triggerRef: MutableRefObject<HTMLButtonElement | null>;
}) {
  return (
    <OGDialog open={open} onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <OGDialogTemplate
        showCloseButton={false}
        title={title}
        className="w-11/12 max-w-lg"
        main={<p className="text-text-primary text-start text-sm">{body}</p>}
        selection={{ selectHandler: onConfirm, selectText: action }}
      />
    </OGDialog>
  );
}

/** One source: its name, whether it takes deliveries, its address, and what a manager can do. */
function Row({
  source,
  canManage,
  busy,
  onRotate,
  onRetire,
  onRemove,
}: {
  source: EventSource;
  canManage: boolean;
  busy: boolean;
  onRotate: (done: () => void) => void;
  onRetire: (done: () => void) => void;
  onRemove: (done: () => void) => void;
}) {
  const localize = useLocalize();
  const [menuOpen, setMenuOpen] = useState(false);
  const [asking, setAsking] = useState<'rotate' | 'retire' | 'remove' | null>(null);
  const rotateRef = useRef<HTMLButtonElement | null>(null);
  const retireRef = useRef<HTMLButtonElement | null>(null);
  const removeRef = useRef<HTMLButtonElement | null>(null);
  const active = source.status === 'active';
  const close = () => setAsking(null);

  const items = useMemo(() => {
    const opens = (
      label: TranslationKeys,
      which: 'rotate' | 'retire' | 'remove',
      ref: MutableRefObject<HTMLButtonElement | null>,
      icon: JSX.Element,
      disabled = false,
    ) => ({
      label: localize(label),
      onClick: () => setAsking(which),
      icon,
      disabled,
      ariaHasPopup: 'dialog' as const,
      hideOnClick: false,
      ref,
      render: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props} />,
    });
    return [
      ...(source.rotating
        ? [
            opens(
              'com_ui_events_source_retire',
              'retire',
              retireRef,
              <Undo2 className="icon-sm text-text-primary me-2" aria-hidden="true" />,
              busy,
            ),
          ]
        : [
            opens(
              'com_ui_events_source_rotate',
              'rotate',
              rotateRef,
              <KeyRound className="icon-sm text-text-primary me-2" aria-hidden="true" />,
              busy,
            ),
          ]),
      opens(
        'com_ui_remove',
        'remove',
        removeRef,
        <Trash className="icon-sm text-text-primary me-2" aria-hidden="true" />,
      ),
    ];
  }, [localize, source.rotating, busy]);

  return (
    <li
      data-testid="event-source"
      className="group hover:bg-surface-secondary flex flex-col gap-1 rounded-lg px-2 py-1.5"
    >
      <div className="flex items-center gap-2">
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="text-text-primary truncate text-sm font-medium" title={source.name}>
            {source.name}
          </span>
          <Owner access={source.access} />
        </span>
        {source.rotating && <Chip tone="warning">{localize('com_ui_events_source_rotating')}</Chip>}
        <Chip tone={active ? 'success' : 'warning'}>
          {localize(
            active ? 'com_ui_events_connection_active' : 'com_ui_events_connection_suspended',
          )}
        </Chip>
        <Share access={source.access} name={source.name} canManage={canManage} />
        {canManage && (
          <DropdownPopup
            portal={true}
            menuId={`event-source-menu-${source.id}`}
            focusLoop={true}
            className="z-[125]"
            unmountOnHide={true}
            isOpen={menuOpen}
            setIsOpen={setMenuOpen}
            trigger={
              <Ariakit.MenuButton
                aria-label={`${localize('com_ui_events_source_options')}: ${source.name}`}
                className={rowActionClasses({ open: menuOpen })}
              >
                <Ellipsis className="size-4" aria-hidden={true} />
              </Ariakit.MenuButton>
            }
            items={items}
          />
        )}
      </div>
      <code className="text-text-secondary text-2xs break-all">{source.url}</code>
      {canManage && (
        <>
          <Confirm
            open={asking === 'rotate'}
            title={localize('com_ui_events_source_rotate')}
            body={localize('com_ui_events_source_rotate_confirm', { 0: source.name })}
            action={localize('com_ui_events_source_rotate')}
            onOpenChange={(open) => setAsking(open ? 'rotate' : null)}
            onConfirm={() => onRotate(close)}
            triggerRef={rotateRef}
          />
          <Confirm
            open={asking === 'retire'}
            title={localize('com_ui_events_source_retire')}
            body={localize('com_ui_events_source_retire_confirm', { 0: source.name })}
            action={localize('com_ui_events_source_retire')}
            onOpenChange={(open) => setAsking(open ? 'retire' : null)}
            onConfirm={() => onRetire(close)}
            triggerRef={retireRef}
          />
          <Remove
            open={asking === 'remove'}
            id={source.id}
            name={source.name}
            onOpenChange={(open) => setAsking(open ? 'remove' : null)}
            onConfirm={() => onRemove(close)}
            triggerRef={removeRef}
          />
        </>
      )}
    </li>
  );
}
