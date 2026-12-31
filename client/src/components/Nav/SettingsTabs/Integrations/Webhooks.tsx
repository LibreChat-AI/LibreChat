import { useId, useRef, useState, useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Webhook, Plus, RefreshCw } from 'lucide-react';
import { CopyButton } from '@librechat/chat/components';
import { CONNECTION_NAME_MAX_LENGTH, MutationKeys } from 'librechat-data-provider';
import {
  EmptyState,
  ErrorCard,
  Chip,
  Alert,
  Input,
  Label,
  Button,
  Spinner,
  Skeleton,
  OGDialog,
  FilterInput,
  OGDialogTemplate,
} from '@librechat/client';
import type { EventSetupAccess, EventSource, EventSourceSecret } from 'librechat-data-provider';
import type { RefObject } from 'react';
import SharedLinkCopyButton from '~/components/Conversations/ConvoOptions/SharedLinkCopyButton';
import { useEventSources, useEventSourceMutations } from '~/data-provider/Events';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import { setupErrorLabel } from '~/components/Events/errors';
import { useCopyToClipboard, useLocalize } from '~/hooks';
import Share, { Owner } from '~/components/Events/Share';
import Confirm from './Confirm';
import { cn } from '~/utils';

/** The least time the rotate icon turns and its button stays disabled, however fast the answer. */
const ROTATE_HOLD_MS = 1000;

/**
 * The tenant's webhook sources as a flat list: search, a row per source that opens it, and a
 * way to copy its address. Adding one needs `manage:events`, as before.
 */
export default function Webhooks({
  open,
  viewerId,
  access,
  onOpenChange,
  triggerRef,
}: {
  open: boolean;
  viewerId?: string;
  access: EventSetupAccess;
  onOpenChange: (open: boolean) => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
}) {
  const localize = useLocalize();
  const id = useId();
  const list = useEventSources(open);
  const listFailure = useQueryFailure(list, String(open));
  const mutations = useEventSourceMutations();
  const cache = useQueryClient().getMutationCache();
  const [query, setQuery] = useState('');
  /** What the endpoint dialog shows; kept while it closes so its content does not vanish. */
  const [selected, setSelected] = useState<string | 'new' | null>(null);
  const [editing, setEditing] = useState(false);
  /**
   * Secrets answered by a create or a rotation, by source, until their own endpoint has been
   * shown and closed: the server never returns them again, and the shared mutations keep only
   * their latest answer.
   */
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const keep = (answer: EventSourceSecret) =>
    setSecrets((current) => ({ ...current, [answer.source.id]: answer.secret }));
  /** Counts Add webhook drafts, so a creation answers only in the draft that sent it. */
  const drafts = useRef(0);
  const [draft, setDraft] = useState(0);
  const [sent, setSent] = useState<number | null>(null);
  /** The button that opened the endpoint dialog, which takes focus back when it closes. */
  const opener = useRef<HTMLButtonElement | null>(null);
  const show = (target: string | 'new', button: HTMLButtonElement) => {
    opener.current = button;
    if (target === 'new') {
      drafts.current += 1;
      setDraft(drafts.current);
    }
    setSelected(target);
    setEditing(true);
  };
  const sources = list.data?.sources ?? [];
  const full = list.data?.limit != null && sources.length >= list.data.limit;
  const addable = access.manage && list.data?.configured === true && !full;
  const needle = query.trim().toLowerCase();
  const shown = sources.filter((source) => source.name.toLowerCase().includes(needle));
  const made = mutations.create.data?.source;
  /** A source just added shows from the answer until the list is read again. */
  const source =
    sources.find((one) => one.id === selected) ?? (made?.id === selected ? made : undefined);

  return (
    <OGDialog open={open} onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <OGDialogTemplate
        className="w-11/12 max-w-2xl"
        title={localize('com_ui_events_provider_webhooks')}
        showCancelButton={false}
        showCloseButton={true}
        main={
          <div className="flex flex-col gap-3">
            {sources.length > 0 && (
              <FilterInput
                inputId={`${id}-search`}
                label={localize('com_ui_search')}
                surface="transparent"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                resultCount={shown.length}
              />
            )}
            {list.isLoading && listFailure == null && (
              <div role="status" className="space-y-2">
                <span className="sr-only">{localize('com_ui_events_sources_loading')}</span>
                <Skeleton className="h-9 w-full rounded-lg" />
                <Skeleton className="h-11 w-full rounded-lg" />
              </div>
            )}
            {listFailure != null && (
              <ErrorCard
                message={localize('com_ui_events_sources_error')}
                manualRetryFailed={listFailure.manualRetryFailed}
                action={retryAction(listFailure, localize('com_ui_retry'))}
              />
            )}
            {list.data != null && sources.length === 0 && (
              <EmptyState icon={Webhook} title={localize('com_ui_events_sources_empty')} />
            )}
            {shown.length > 0 && (
              <ul className="flex max-h-[50vh] flex-col overflow-y-auto">
                {shown.map((one) => (
                  <Row key={one.id} source={one} onOpen={(button) => show(one.id, button)} />
                ))}
              </ul>
            )}
            {full && (
              <p className="text-text-secondary text-xs">
                {localize('com_ui_events_sources_full', { 0: list.data?.limit ?? 0 })}
              </p>
            )}
          </div>
        }
        buttons={
          addable ? (
            <Button
              type="button"
              aria-haspopup="dialog"
              onClick={(event) => show('new', event.currentTarget)}
            >
              <Plus className="size-4" aria-hidden="true" />
              {localize('com_ui_integrations_add_webhook')}
            </Button>
          ) : undefined
        }
      />
      {(selected === 'new' || source != null) && (
        <Endpoint
          key={draft}
          open={editing}
          triggerRef={opener}
          source={source}
          viewerId={viewerId}
          canManage={access.manage}
          mutations={mutations}
          secret={source != null ? secrets[source.id] : undefined}
          onAnswer={keep}
          sentHere={sent === draft}
          onCreate={() => {
            const mine = drafts.current;
            setSent(mine);
            return (made) => {
              if (drafts.current === mine) {
                setSelected((current) => (current === 'new' ? made : current));
              }
            };
          }}
          onClose={() => {
            if (source != null) {
              setSecrets(({ [source.id]: _seen, ...rest }) => rest);
            }
            /** A request in flight keeps its observer, so its answer still reaches `keep`. */
            for (const held of [mutations.create, mutations.rotate]) {
              if (!held.isLoading) {
                held.reset();
              }
            }
            /** A reset lets go of the hold only; settled answers still carry the secret. */
            for (const key of [
              MutationKeys.createAgentEventSource,
              MutationKeys.rotateAgentEventSource,
            ]) {
              for (const settled of cache.findAll({ mutationKey: [key], exact: true })) {
                if (settled.state.status !== 'loading') cache.remove(settled);
              }
            }
            setEditing(false);
          }}
        />
      )}
    </OGDialog>
  );
}

function Row({
  source,
  onOpen,
}: {
  source: EventSource;
  onOpen: (button: HTMLButtonElement) => void;
}) {
  const localize = useLocalize();
  return (
    <li className="flex items-center gap-2 rounded-lg pe-2">
      <Button
        type="button"
        variant="ghost"
        aria-haspopup="dialog"
        className="min-w-0 flex-1 justify-start"
        onClick={(event) => onOpen(event.currentTarget)}
      >
        <span className="text-text-primary truncate text-sm font-normal">{source.name}</span>
        {source.status !== 'active' && (
          <Chip tone="warning">{localize('com_ui_events_connection_suspended')}</Chip>
        )}
      </Button>
      <Copy
        value={source.url}
        label={localize('com_ui_integrations_copy_url', { 0: source.name })}
      />
    </li>
  );
}

function Copy({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const copy = useCopyToClipboard({ text: value });
  return <CopyButton isCopied={copied} iconOnly label={label} onClick={() => copy(setCopied)} />;
}

/** A read-only value with a way to copy it. */
function Field({
  label,
  value,
  focusOnCreate,
}: {
  label: string;
  value: string;
  focusOnCreate?: boolean;
}) {
  const id = useId();
  const localize = useLocalize();
  const input = useRef<HTMLInputElement>(null);
  // Creation replaces the form inside the same open dialog, so Radix does not autofocus again.
  useEffect(() => {
    if (focusOnCreate) input.current?.focus();
  }, [focusOnCreate]);
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id} className="text-sm font-medium">
        {label}
      </Label>
      <SharedLinkCopyButton
        id={id}
        inputRef={input}
        sharedLink={value}
        copyLabel={label}
        copiedMessage={localize('com_ui_copied')}
      />
    </div>
  );
}

/**
 * One source: its address, the secret only when it was just made (it is never shown again),
 * rotating, retiring the older secret, sharing and removal. With no source, a name to add one.
 */
function Endpoint({
  open,
  triggerRef,
  source,
  viewerId,
  canManage,
  mutations,
  secret,
  onAnswer,
  sentHere,
  onCreate,
  onClose,
}: {
  open: boolean;
  triggerRef: RefObject<HTMLButtonElement | null>;
  source?: EventSource;
  viewerId?: string;
  canManage: boolean;
  mutations: ReturnType<typeof useEventSourceMutations>;
  /** This endpoint's secret, while it has not been shown and closed yet. */
  secret?: string;
  onAnswer: (answer: EventSourceSecret) => void;
  /** Whether the creation in the shared mutation was sent from this draft. */
  sentHere: boolean;
  /** Called when a creation is sent; returns what to do with its id once it lands. */
  onCreate: () => (id: string) => void;
  onClose: () => void;
}) {
  const localize = useLocalize();
  const id = useId();
  const { create, rotate, retire, remove } = mutations;
  const [name, setName] = useState('');
  const [asking, setAsking] = useState<'retire' | 'remove' | null>(null);
  const retireRef = useRef<HTMLButtonElement | null>(null);
  const removeRef = useRef<HTMLButtonElement | null>(null);
  /** The confirmation has no trigger of its own, so its opener takes focus back. */
  const refocus = (ref: RefObject<HTMLButtonElement | null>) =>
    setTimeout(() => ref.current?.focus(), 0);
  /** Rotate stays disabled for at least the hold, and for as long as its request is in flight. */
  const [held, setHeld] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  const turning = held || rotate.isLoading;
  /** The shared mutations outlive a closed dialog, so each error shows only where it was asked. */
  const created: unknown = source == null && sentHere ? create.error : undefined;
  const rotated: unknown =
    source != null && rotate.variables === source.id ? rotate.error : undefined;
  const failure = created ?? rotated;

  const add = () => {
    const trimmed = name.trim();
    if (trimmed === '' || create.isLoading) return;
    const created = onCreate();
    create.mutate(
      { name: trimmed },
      {
        onSuccess: (made) => {
          onAnswer(made);
          created(made.source.id);
        },
      },
    );
  };

  const turn = () => {
    if (source == null || turning) return;
    setHeld(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setHeld(false), ROTATE_HOLD_MS);
    rotate.mutate(source.id, { onSuccess: onAnswer });
  };

  if (source == null) {
    return (
      <OGDialog open={open} onOpenChange={(next) => !next && onClose()} triggerRef={triggerRef}>
        <OGDialogTemplate
          className="w-11/12 max-w-lg"
          title={localize('com_ui_integrations_add_webhook')}
          main={
            <form
              id={`${id}-form`}
              className="flex flex-col gap-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                event.stopPropagation();
                add();
              }}
            >
              <Label htmlFor={`${id}-name`} className="text-sm font-medium">
                {localize('com_ui_name')}
              </Label>
              <Input
                id={`${id}-name`}
                value={name}
                maxLength={CONNECTION_NAME_MAX_LENGTH}
                onChange={(event) => setName(event.target.value)}
              />
              {failure != null && (
                <Alert variant="error">{localize(setupErrorLabel(failure))}</Alert>
              )}
            </form>
          }
          selection={
            <Button
              type="submit"
              form={`${id}-form`}
              variant="submit"
              aria-busy={create.isLoading && sentHere}
              disabled={name.trim() === '' || create.isLoading}
            >
              <span className="inline-grid place-items-center">
                <span className={create.isLoading && sentHere ? 'opacity-0' : undefined}>
                  {localize('com_ui_add')}
                </span>
                {create.isLoading && sentHere && (
                  <Spinner className="absolute size-4" aria-hidden="true" />
                )}
              </span>
            </Button>
          }
        />
      </OGDialog>
    );
  }

  return (
    <OGDialog open={open} onOpenChange={(next) => !next && onClose()} triggerRef={triggerRef}>
      <OGDialogTemplate
        className="w-11/12 max-w-lg"
        title={source.name}
        showCancelButton={false}
        showCloseButton={true}
        main={
          <div className="flex flex-col gap-4">
            {viewerId != null && source.access?.owner?.id !== viewerId && (
              <Owner access={source.access} />
            )}
            <Field
              label={localize('com_ui_events_source_url')}
              value={source.url}
              focusOnCreate={open && sentHere}
            />
            {secret != null && (
              <>
                <Field label={localize('com_ui_events_source_secret')} value={secret} />
                <Alert variant="warning">{localize('com_ui_events_source_secret_once')}</Alert>
              </>
            )}
            {source.rotating && (
              <Chip tone="warning" className="self-start">
                {localize('com_ui_events_source_rotating')}
              </Chip>
            )}
            {failure != null && <Alert variant="error">{localize(setupErrorLabel(failure))}</Alert>}
          </div>
        }
        leftButtons={
          canManage ? (
            <>
              <Button
                ref={removeRef}
                type="button"
                variant="destructive"
                aria-haspopup="dialog"
                onClick={() => setAsking('remove')}
              >
                {localize('com_ui_delete')}
              </Button>
              <Share access={source.access} name={source.name} canManage={canManage} footer />
            </>
          ) : (
            <Share access={source.access} name={source.name} canManage={canManage} footer />
          )
        }
        buttons={
          canManage &&
          (source.rotating ? (
            <Button
              ref={retireRef}
              type="button"
              variant="outline"
              aria-haspopup="dialog"
              onClick={() => setAsking('retire')}
            >
              {localize('com_ui_events_source_retire')}
            </Button>
          ) : (
            <Button
              type="button"
              variant="outline"
              disabled={turning}
              aria-busy={turning}
              onClick={turn}
            >
              <RefreshCw
                className={cn(
                  'size-4',
                  turning && 'animate-rotate-once motion-reduce:animate-none',
                )}
                aria-hidden="true"
              />
              {localize('com_ui_rotate')}
            </Button>
          ))
        }
      />
      <Confirm
        open={asking === 'retire'}
        title={localize('com_ui_events_source_retire')}
        action={localize('com_ui_events_source_retire')}
        pending={retire.isLoading}
        error={retire.isError ? localize(setupErrorLabel(retire.error)) : undefined}
        onOpenChange={(open) => {
          setAsking(open ? 'retire' : null);
          retire.reset();
          if (!open) refocus(retireRef);
        }}
        onConfirm={() => retire.mutate(source.id, { onSuccess: () => setAsking(null) })}
      >
        {localize('com_ui_events_source_retire_confirm', { 0: source.name })}
      </Confirm>
      <Confirm
        open={asking === 'remove'}
        connection={source.id}
        title={localize('com_ui_integrations_delete_title', { 0: source.name })}
        action={localize('com_ui_delete')}
        pending={remove.isLoading}
        error={remove.isError ? localize(setupErrorLabel(remove.error)) : undefined}
        onOpenChange={(open) => {
          setAsking(open ? 'remove' : null);
          remove.reset();
          if (!open) refocus(removeRef);
        }}
        onConfirm={() =>
          remove.mutate(source.id, {
            onSuccess: () => {
              setAsking(null);
              onClose();
            },
          })
        }
      />
    </OGDialog>
  );
}
