import { useId, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Star, StarOff, Ban, Eye, EyeOff, Undo2, FlagOff } from 'lucide-react';
import {
  Label,
  Alert,
  Button,
  Spinner,
  OGDialog,
  Textarea,
  Checkbox,
  InfoHoverCard,
  useToastContext,
} from '@librechat/client';
import type {
  ListingKind,
  ListingState,
  TListingJob,
  ListingVisibility,
} from 'librechat-data-provider';
import type { MenuItemProps } from '~/common/menus';
import type { TranslationKeys } from '~/hooks';
import {
  useListingJobsQuery,
  useListingActionMutation,
  useRetryListingJobMutation,
} from '~/data-provider/Marketplace/review';
import { listingPath } from '~/components/Workspace/paths';
import { marketplaceErrorKey } from '../Publish/errors';
import More from '~/components/Workspace/Page/More';
import { useLocalize } from '~/hooks';
import Dialog from '../Dialog';
import Retry from '../Retry';

/** Asks before a published listing is taken off the marketplace. */
function Unlist({ id, name, onClose }: { id: string; name: string; onClose: () => void }) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const mutation = useListingActionMutation({
    onSuccess: () => {
      onClose();
      showToast({ status: 'success', message: localize('com_marketplace_unlist_done') });
    },
    onError: (error) =>
      showToast({ status: 'error', message: localize(marketplaceErrorKey(error)) }),
  });
  return (
    <Dialog
      width="confirm"
      title={localize('com_marketplace_unlist_title', { 0: name })}
      cancelDisabled={mutation.isLoading}
      selection={
        <Button
          type="button"
          disabled={mutation.isLoading}
          onClick={() => mutation.mutate({ id, action: 'unlist' })}
        >
          {mutation.isLoading && <Spinner className="size-4" />}
          {localize('com_marketplace_unlist')}
        </Button>
      }
    />
  );
}

function Takedown({
  id,
  name,
  removed,
  server,
  onClose,
  onDone,
}: {
  id: string;
  name: string;
  /** An already removed listing can only be escalated to disabling the installed copies. */
  removed: boolean;
  /** An MCP server listing has no copies: its server is removed, so the takedown cannot be undone. */
  server: boolean;
  onClose: () => void;
  onDone: () => void;
}) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const field = useId();
  const [reason, setReason] = useState('');
  const [choice, setChoice] = useState(removed);
  /** The dialog can outlive the removal, so a removed listing is forced on whatever was picked before. */
  const disableCopies = choice || removed;
  /** The label names exactly what happens: removal, removal with the copies, or, for a listing
   *  already removed, only the copies. */
  let confirm: TranslationKeys = 'com_marketplace_takedown';
  if (removed) {
    confirm = 'com_marketplace_takedown_copies';
  } else if (disableCopies) {
    confirm = 'com_marketplace_takedown_with_copies';
  }
  const mutation = useListingActionMutation({
    onSuccess: () => {
      onClose();
      onDone();
      showToast({ status: 'success', message: localize('com_marketplace_takedown_done') });
    },
    onError: (error) =>
      showToast({ status: 'error', message: localize(marketplaceErrorKey(error)) }),
  });
  return (
    <Dialog
      width="confirm"
      title={localize('com_marketplace_takedown_title', { 0: name })}
      cancelDisabled={mutation.isLoading}
      main={
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <Label variant="field" htmlFor={field}>
              {localize('com_marketplace_takedown_reason')}
            </Label>
            <Textarea
              id={field}
              value={reason}
              maxLength={1024}
              aria-required
              onChange={(e) => setReason(e.target.value)}
            />
          </div>
          {server ? (
            <Alert variant="warning">{localize('com_marketplace_takedown_server_desc')}</Alert>
          ) : (
            <div className="flex items-center gap-2">
              <Checkbox
                id={`${field}-copies`}
                checked={disableCopies}
                disabled={removed}
                onCheckedChange={(value) => setChoice(value === true)}
                aria-labelledby={`${field}-copies-label`}
              />
              <Label
                id={`${field}-copies-label`}
                htmlFor={`${field}-copies`}
                variant="option"
                className="w-fit"
              >
                {localize('com_marketplace_takedown_copies')}
              </Label>
              <InfoHoverCard icon="info" text={localize('com_marketplace_takedown_desc')} />
            </div>
          )}
        </div>
      }
      selection={
        <Button
          type="button"
          variant="destructive"
          disabled={reason.trim() === '' || mutation.isLoading}
          onClick={() =>
            mutation.mutate({
              id,
              action: 'takedown',
              reason: reason.trim(),
              disableCopies: !server && disableCopies,
            })
          }
        >
          {mutation.isLoading && <Spinner className="size-4" />}
          {localize(confirm)}
        </Button>
      }
    />
  );
}

const CONFIRM = {
  restore: {
    title: 'com_marketplace_restore_title',
    desc: 'com_marketplace_restore_desc',
    label: 'com_marketplace_restore',
    done: 'com_marketplace_restore_done',
  },
  dismiss: {
    title: 'com_marketplace_dismiss_reports_title',
    desc: 'com_marketplace_dismiss_reports_desc',
    label: 'com_marketplace_dismiss_reports',
    done: 'com_marketplace_dismiss_reports_done',
  },
} as const;

/** A moderator's one-step action on a listing, behind a confirmation with a solid button. */
function Confirm({
  id,
  name,
  action,
  onClose,
}: {
  id: string;
  name: string;
  action: keyof typeof CONFIRM;
  onClose: () => void;
}) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const copy = CONFIRM[action];
  const mutation = useListingActionMutation({
    onSuccess: () => {
      onClose();
      showToast({ status: 'success', message: localize(copy.done) });
    },
    onError: (error) =>
      showToast({ status: 'error', message: localize(marketplaceErrorKey(error)) }),
  });
  return (
    <Dialog
      width="confirm"
      title={localize(copy.title, { 0: name })}
      description={localize(copy.desc)}
      cancelDisabled={mutation.isLoading}
      selection={
        <Button
          type="button"
          variant="default"
          disabled={mutation.isLoading}
          onClick={() => mutation.mutate({ id, action })}
        >
          {mutation.isLoading && <Spinner className="size-4" />}
          {localize(copy.label)}
        </Button>
      }
    />
  );
}

const JOB_LABELS = {
  pending: 'com_marketplace_job_pending',
  running: 'com_marketplace_job_running',
  done: 'com_marketplace_job_done',
  failed: 'com_marketplace_job_failed',
} as const;

/** Where a takedown stands: its steps run in the background and a failed job can be retried. */
export function JobStatus({ id, enabled }: { id: string; enabled: boolean }) {
  const localize = useLocalize();
  const jobs = useListingJobsQuery(id, enabled);
  if (enabled && jobs.isError) {
    return (
      <Alert variant="error">
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <span>{localize('com_marketplace_error_job_status')}</span>
          <Retry working={jobs.isFetching} onClick={() => jobs.refetch()} />
        </div>
      </Alert>
    );
  }
  const job: TListingJob | undefined = jobs.data?.find((entry) => entry.type === 'takedown');
  if (!enabled || !job) {
    return null;
  }
  return <TakedownStatus id={id} job={job} />;
}

export function TakedownStatus({ id, job }: { id: string; job: TListingJob }) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const retry = useRetryListingJobMutation(id);
  const failed = job.state === 'failed';
  const variants = { failed: 'error', done: 'success' } as const;
  return (
    <Alert variant={variants[job.state as 'failed' | 'done'] ?? 'info'} role="status">
      <div className="flex w-full flex-wrap items-center justify-between gap-2">
        <span>{localize(JOB_LABELS[job.state])}</span>
        {failed && (
          <Retry
            label="com_marketplace_takedown_retry"
            working={retry.isLoading}
            onClick={() =>
              retry.mutate(undefined, {
                onError: (error) =>
                  showToast({ status: 'error', message: localize(marketplaceErrorKey(error)) }),
              })
            }
          />
        )}
      </div>
    </Alert>
  );
}

const DONE = {
  promote: 'com_marketplace_promote_done',
  demote: 'com_marketplace_demote_done',
  unlist: 'com_marketplace_unlist_done',
  relist: 'com_marketplace_relist_done',
} as const;

/**
 * What can be done to a listing besides deciding a version. A moderator can promote, demote and
 * take it down; the owner (or a moderator) can unlist a published listing and relist an unlisted
 * one. A takedown lands on the detail page, where its job status and retry live.
 */
export default function ModerationActions({
  id,
  name,
  slug,
  state,
  kind,
  versionId,
  promoted = false,
  visibility,
  unlistedByModerator = false,
  moderator = true,
  dismissible = false,
  part = 'all',
}: {
  id: string;
  name: string;
  slug: string;
  state: ListingState;
  /** An MCP server listing's takedown removes its server, so it is never offered Restore. */
  kind?: ListingKind;
  /** Set when a moderator unlisted the listing: only a moderator can relist it then. */
  unlistedByModerator?: boolean;
  /** Live approved version currently shown; Promote is offered only when bound to it. */
  versionId?: string;
  /** Whether the listing is on the promoted rail, which picks Promote or Remove promotion. */
  promoted?: boolean;
  /** Only a tenant-visible listing can appear on the rail, so only it can be promoted. */
  visibility?: ListingVisibility;
  moderator?: boolean;
  /** Offers Dismiss reports, for a view of a reported listing. */
  dismissible?: boolean;
  /**
   * Which actions, laid out for where they sit. `all` is a page bar: a lone action as itself,
   * several in a menu. In a dialog's action row the takedown is `removal`, the dialog's solid destructive button
   * at the start of the row, and the rest are `buttons` (each its own outline button) or `menu`
   * (one outline menu button, or the action itself when there is one).
   */
  part?: 'all' | 'removal' | 'buttons' | 'menu';
}) {
  const navigate = useNavigate();
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const [open, setOpen] = useState(false);
  const [unlisting, setUnlisting] = useState(false);
  const takedownRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const [confirm, setConfirm] = useState<keyof typeof CONFIRM | null>(null);
  const unlistRef = useRef<HTMLButtonElement>(null);
  const mutation = useListingActionMutation({
    onSuccess: (_, vars) =>
      showToast({
        status: 'success',
        message: localize(DONE[vars.action as keyof typeof DONE]),
      }),
    onError: (error) =>
      showToast({ status: 'error', message: localize(marketplaceErrorKey(error)) }),
  });
  const published = state === 'published';
  /** One action at a time: a second click while one is in flight would repeat or contradict it. */
  const busy = mutation.isLoading;
  const items: MenuItemProps[] = [
    {
      id: 'promote',
      label: localize('com_marketplace_promote'),
      icon: <Star className="text-text-secondary size-4" aria-hidden="true" />,
      show: moderator && published && !promoted && visibility === 'tenant' && versionId != null,
      disabled: busy,
      onClick: () => mutation.mutate({ id, action: 'promote', versionId }),
    },
    {
      id: 'demote',
      label: localize('com_marketplace_demote'),
      icon: <StarOff className="text-text-secondary size-4" aria-hidden="true" />,
      show: moderator && published && promoted,
      disabled: busy,
      onClick: () => mutation.mutate({ id, action: 'demote' }),
    },
    {
      id: 'unlist',
      label: localize('com_marketplace_unlist'),
      icon: <EyeOff className="text-text-secondary size-4" aria-hidden="true" />,
      show: published,
      hideOnClick: false,
      ref: unlistRef,
      disabled: busy,
      onClick: () => setUnlisting(true),
    },
    {
      id: 'relist',
      label: localize('com_marketplace_relist'),
      icon: <Eye className="text-text-secondary size-4" aria-hidden="true" />,
      show: state === 'unlisted' && (moderator || !unlistedByModerator),
      disabled: busy,
      onClick: () => mutation.mutate({ id, action: 'relist' }),
    },
    {
      id: 'dismiss',
      label: localize('com_marketplace_dismiss_reports'),
      icon: <FlagOff className="text-text-secondary size-4" aria-hidden="true" />,
      show: moderator && dismissible && state !== 'removed',
      hideOnClick: false,
      ref: confirmRef,
      onClick: () => setConfirm('dismiss'),
    },
    {
      id: 'restore',
      label: localize('com_marketplace_restore'),
      icon: <Undo2 className="text-text-secondary size-4" aria-hidden="true" />,
      show: moderator && state === 'removed' && kind !== 'mcpServer',
      hideOnClick: false,
      ref: confirmRef,
      onClick: () => setConfirm('restore'),
    },
    {
      id: 'takedown',
      label: localize('com_marketplace_takedown'),
      icon: <Ban className="text-text-destructive size-4" aria-hidden="true" />,
      /** A removed MCP listing has no copies left to disable, so there is nothing further to take down. */
      show: moderator && !(kind === 'mcpServer' && state === 'removed'),
      hideOnClick: false,
      ref: takedownRef,
      onClick: () => setOpen(true),
    },
  ];
  const shown = items.filter((item) => item.show !== false);
  const removal = shown.find((item) => item.id === 'takedown');
  const rest = part === 'all' ? shown : shown.filter((item) => item.id !== 'takedown');
  const footer = part !== 'all';
  /** A lone action is shown as itself: a menu of one hides it behind a click for nothing. */
  const direct = part === 'buttons' || rest.length === 1 ? rest : [];
  return (
    <>
      {part === 'removal' && removal != null && (
        <Button ref={removal.ref} type="button" variant="destructive" onClick={removal.onClick}>
          {removal.label}
        </Button>
      )}
      {part !== 'removal' &&
        direct.map((item) => (
          <Button
            key={item.id}
            ref={item.ref}
            type="button"
            variant={footer ? 'outline' : 'ghost'}
            size={footer ? 'default' : 'sm'}
            disabled={item.disabled}
            onClick={item.onClick}
          >
            {!footer && item.icon}
            {item.label}
          </Button>
        ))}
      {part !== 'removal' && direct.length === 0 && rest.length > 1 && (
        <More items={rest} footer={footer} />
      )}
      <OGDialog
        open={confirm != null}
        onOpenChange={(next) => !next && setConfirm(null)}
        triggerRef={confirmRef}
      >
        {confirm && (
          <Confirm id={id} name={name} action={confirm} onClose={() => setConfirm(null)} />
        )}
      </OGDialog>
      <OGDialog open={unlisting} onOpenChange={setUnlisting} triggerRef={unlistRef}>
        <Unlist id={id} name={name} onClose={() => setUnlisting(false)} />
      </OGDialog>
      <OGDialog open={open} onOpenChange={setOpen} triggerRef={takedownRef}>
        <Takedown
          id={id}
          name={name}
          removed={state === 'removed'}
          server={kind === 'mcpServer'}
          onClose={() => setOpen(false)}
          onDone={() => navigate(listingPath(slug))}
        />
      </OGDialog>
    </>
  );
}
