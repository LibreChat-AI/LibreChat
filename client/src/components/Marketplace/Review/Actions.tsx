import { useId, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Star, StarOff, Ban, Eye, EyeOff } from 'lucide-react';
import {
  Label,
  Alert,
  Button,
  Spinner,
  OGDialog,
  Textarea,
  Checkbox,
  OGDialogTemplate,
  useToastContext,
} from '@librechat/client';
import type { ListingState, TListingJob, ListingVisibility } from 'librechat-data-provider';
import type { MenuItemProps } from '~/common/menus';
import {
  useListingJobsQuery,
  useListingActionMutation,
  useRetryListingJobMutation,
} from '~/data-provider/Marketplace/review';
import { listingPath } from '~/components/Workspace/paths';
import { marketplaceErrorKey } from '../Publish/errors';
import More from '~/components/Workspace/Page/More';
import { useLocalize } from '~/hooks';

function Takedown({
  id,
  name,
  removed,
  onClose,
  onDone,
}: {
  id: string;
  name: string;
  /** An already removed listing can only be escalated to disabling the installed copies. */
  removed: boolean;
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
    <OGDialogTemplate
      title={localize('com_marketplace_takedown_title', { 0: name })}
      description={localize('com_marketplace_takedown_desc')}
      className="max-w-md"
      cancelDisabled={mutation.isLoading}
      main={
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={field}>{localize('com_marketplace_report_reason')}</Label>
            <Textarea
              id={field}
              value={reason}
              maxLength={1024}
              aria-required
              onChange={(e) => setReason(e.target.value)}
            />
          </div>
          <div className="flex items-start gap-2">
            <Checkbox
              id={`${field}-copies`}
              checked={disableCopies}
              disabled={removed}
              onCheckedChange={(value) => setChoice(value === true)}
              aria-labelledby={`${field}-copies-label`}
            />
            <Label id={`${field}-copies-label`} htmlFor={`${field}-copies`} variant="option">
              {localize('com_marketplace_takedown_copies')}
            </Label>
          </div>
        </div>
      }
      selection={
        <Button
          type="button"
          variant="destructive"
          disabled={reason.trim() === '' || mutation.isLoading}
          onClick={() =>
            mutation.mutate({ id, action: 'takedown', reason: reason.trim(), disableCopies })
          }
        >
          {mutation.isLoading && <Spinner className="size-4" />}
          {localize('com_marketplace_takedown')}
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
  const { showToast } = useToastContext();
  const jobs = useListingJobsQuery(id, enabled);
  const retry = useRetryListingJobMutation(id);
  if (enabled && jobs.isError) {
    return (
      <Alert variant="error">
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <span>{localize('com_marketplace_error_job_status')}</span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={jobs.isFetching}
            onClick={() => jobs.refetch()}
          >
            {localize('com_ui_retry')}
          </Button>
        </div>
      </Alert>
    );
  }
  const job: TListingJob | undefined = jobs.data?.find((entry) => entry.type === 'takedown');
  if (!enabled || !job) {
    return null;
  }
  const failed = job.state === 'failed';
  const variants = { failed: 'error', done: 'success' } as const;
  return (
    <Alert variant={variants[job.state as 'failed' | 'done'] ?? 'info'} role="status">
      <div className="flex w-full flex-wrap items-center justify-between gap-2">
        <span>{localize(JOB_LABELS[job.state])}</span>
        {failed && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={retry.isLoading}
            onClick={() =>
              retry.mutate(undefined, {
                onError: (error) =>
                  showToast({ status: 'error', message: localize(marketplaceErrorKey(error)) }),
              })
            }
          >
            {localize('com_ui_retry')}
          </Button>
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
  promoted = false,
  visibility,
  moderator = true,
  inline = false,
}: {
  id: string;
  name: string;
  slug: string;
  state: ListingState;
  /** Whether the listing is on the promoted rail, which picks Promote or Remove promotion. */
  promoted?: boolean;
  /** Only a tenant-visible listing can appear on the rail, so only it can be promoted. */
  visibility?: ListingVisibility;
  moderator?: boolean;
  /** Every action as its own button, for a dialog's footer, where a menu would hide them. */
  inline?: boolean;
}) {
  const navigate = useNavigate();
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const [open, setOpen] = useState(false);
  const takedownRef = useRef<HTMLButtonElement>(null);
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
  const items: MenuItemProps[] = [
    {
      label: localize('com_marketplace_promote'),
      icon: <Star className="text-text-secondary size-4" aria-hidden="true" />,
      show: moderator && published && !promoted && visibility === 'tenant',
      onClick: () => mutation.mutate({ id, action: 'promote' }),
    },
    {
      label: localize('com_marketplace_demote'),
      icon: <StarOff className="text-text-secondary size-4" aria-hidden="true" />,
      show: moderator && published && promoted,
      onClick: () => mutation.mutate({ id, action: 'demote' }),
    },
    {
      label: localize('com_marketplace_unlist'),
      icon: <EyeOff className="text-text-secondary size-4" aria-hidden="true" />,
      show: published,
      onClick: () => mutation.mutate({ id, action: 'unlist' }),
    },
    {
      label: localize('com_marketplace_relist'),
      icon: <Eye className="text-text-secondary size-4" aria-hidden="true" />,
      show: state === 'unlisted',
      onClick: () => mutation.mutate({ id, action: 'relist' }),
    },
    {
      label: localize('com_marketplace_takedown'),
      icon: <Ban className="text-text-destructive size-4" aria-hidden="true" />,
      show: moderator,
      hideOnClick: false,
      ref: takedownRef,
      onClick: () => setOpen(true),
    },
  ];
  const shown = items.filter((item) => item.show !== false);
  /** A lone action is shown as itself: a menu of one hides it behind a click for nothing. */
  const direct = inline || shown.length === 1 ? shown : [];
  return (
    <>
      {direct.map((item) => (
        <Button
          key={item.label}
          ref={item.ref}
          type="button"
          variant={inline ? 'outline' : 'ghost'}
          size={inline ? 'default' : 'sm'}
          onClick={item.onClick}
        >
          {item.icon}
          {item.label}
        </Button>
      ))}
      {direct.length === 0 && shown.length > 0 && <More items={items} />}
      <OGDialog open={open} onOpenChange={setOpen} triggerRef={takedownRef}>
        <Takedown
          id={id}
          name={name}
          removed={state === 'removed'}
          onClose={() => setOpen(false)}
          onDone={() => navigate(listingPath(slug))}
        />
      </OGDialog>
    </>
  );
}
