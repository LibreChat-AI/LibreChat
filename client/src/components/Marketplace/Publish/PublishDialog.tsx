import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AccessRoleIds, ResourceType, ListingErrorCodes } from 'librechat-data-provider';
import { useUpdateResourcePermissionsMutation } from 'librechat-data-provider/react-query';
import {
  Alert,
  Button,
  OGDialog,
  Spinner,
  ErrorCard,
  OGDialogClose,
  InfoHoverCard,
} from '@librechat/client';
import type {
  ListingKind,
  ListingAudience,
  TPublishPreview,
  TPublishListingResponse,
} from 'librechat-data-provider';
import type { Finding, Visibility } from './model';
import type { TranslationKeys } from '~/hooks';
import {
  usePublishVersionMutation,
  usePreviewListingMutation,
  usePublishListingMutation,
  readFailure,
} from '~/data-provider/Marketplace/publish';
import { DetailsStep, ReviewStep, VisibilityStep, CapabilityList } from './Steps';
import GuardedLink from '~/components/Workspace/Page/GuardedLink';
import { invalidateListings } from '~/data-provider/Marketplace';
import { GenericGrantAccessDialog } from '~/components/Sharing';
import { PUBLISH_SOURCE, usePublishAccess } from './access';
import { marketplaceErrorKey, isTransient } from './errors';
import { listingPath } from '~/components/Workspace/paths';
import { canRetryError } from '~/hooks/useLoadFailure';
import { FindingsList } from '../Review/Content';
import { useLocalize } from '~/hooks';
import { parseTags } from './model';
import Dialog from '../Dialog';

type Step = 'details' | 'review' | 'visibility' | 'done';

export interface PublishDialogProps {
  kind: ListingKind;
  /** The id of the resource to publish: the prompt group, skill, MCP server or agent. */
  sourceId: string;
  name: string;
  summary?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where focus returns when the dialog closes. */
  triggerRef?: React.RefObject<HTMLElement | null>;
}

function Wizard({
  kind,
  sourceId,
  name,
  summary = '',
  onClose,
}: Omit<PublishDialogProps, 'open' | 'onOpenChange' | 'triggerRef'> & { onClose: () => void }) {
  const localize = useLocalize();
  const { canShareEveryone, canShare, scope } = usePublishAccess(kind);
  const [step, setStep] = useState<Step>('details');
  const [prefill] = useState({ name: name.slice(0, 128), summary: summary.slice(0, 512) });
  const [draft, setDraft] = useState({
    ...prefill,
    category: '',
    tags: '',
  });
  const [changelog, setChangelog] = useState('');
  const [listingId, setListingId] = useState<string>();
  /** Whether the listing already has an approved version, as the latest preview said. */
  const [published, setPublished] = useState(false);
  /**
   * A new version's stored category and tags, prefilled once so they can be kept, edited or
   * cleared. `null` marks a field the author had already set when the first preview ran: its
   * stored value is unknown, so it is always sent as typed.
   */
  const [stored, setStored] = useState<{ category: string | null; tags: string | null }>();
  const latest = useRef(0);
  const previewed = useRef('');
  const running = useRef(false);
  const [preview, setPreview] = useState<TPublishPreview>();
  const held = useRef(preview);
  held.current = preview;
  const [previewFailure, setPreviewFailure] = useState<{
    key: TranslationKeys;
    findings: Finding[];
    transient: boolean;
    retried: boolean;
  }>();
  const [acknowledged, setAcknowledged] = useState(false);
  const [visibility, setVisibility] = useState<Visibility>('private');
  const [result, setResult] = useState<TPublishListingResponse>();
  const [failure, setFailure] = useState<{ key: TranslationKeys; findings: Finding[] }>();
  const [shared, setShared] = useState<'pending' | 'applied' | 'failed'>();
  const [sharing, setSharing] = useState(false);

  const queryClient = useQueryClient();
  const publish = usePublishListingMutation();
  const publishVersion = usePublishVersionMutation();
  const dryRun = usePreviewListingMutation();
  const permissions = useUpdateResourcePermissionsMutation();
  const versionMode = listingId != null;
  const pending = publish.isLoading || publishVersion.isLoading || permissions.isLoading;
  const parsed = parseTags(draft.tags);
  const warned = (preview?.warnings.length ?? 0) > 0;
  const blocked = step === 'review' && (preview == null || (warned && !acknowledged));
  /** The audience is chosen until a version was approved; after that it is the listing's own sharing. */
  const choosing = !published;
  const lastStep: Step = choosing ? 'visibility' : 'review';

  /** Takes the listing id explicitly so the preview and the submission apply the same rules. */
  const buildBody = (existing?: string) => {
    /* A new version keeps the stored card: untouched prefilled fields are left out so they cannot overwrite it. */
    const keep = (value: string, initial: string) => {
      if (existing == null) {
        return value.trim() || undefined;
      }
      /** On a new version a changed prefilled field is sent as is, so clearing it sends '' and clears it. */
      return value === initial ? undefined : value.trim();
    };
    /** On a new version an untouched stored field is left out; a changed one is sent, so '' and [] clear it. */
    const known = existing != null ? stored : undefined;
    const category = draft.category.trim();
    let tags: string[] | undefined = parsed.tags.length > 0 ? parsed.tags : undefined;
    let cardCategory: string | undefined = category || undefined;
    /** A field whose stored value is unknown is sent as typed, so emptying it still clears it. */
    if (known != null) {
      tags = known.tags !== null && parsed.tags.join(', ') === known.tags ? undefined : parsed.tags;
      cardCategory = known.category !== null && category === known.category ? undefined : category;
    }
    const card = {
      name: keep(draft.name, prefill.name),
      /* Left out when empty, the server keeps the stored (or derived) value instead of blanking it. */
      summary: keep(draft.summary, prefill.summary),
      category: cardCategory,
      tags,
    };
    return {
      card,
      changelog: changelog.trim() || undefined,
      acknowledgeWarnings: acknowledged ? true : undefined,
    };
  };

  /** Dry run: what would be published, before anything is stored. */
  const review = (existing = listingId, retrying = false) => {
    previewed.current = changelog;
    running.current = true;
    setPreview(undefined);
    if (!retrying) {
      setPreviewFailure(undefined);
    }
    setAcknowledged(false);
    setStep('review');
    const body = buildBody(existing);
    const token = ++latest.current;
    dryRun.mutate(
      {
        listingId: existing,
        body: existing ? body : { source: { type: PUBLISH_SOURCE[kind], id: sourceId }, ...body },
      },
      {
        onSuccess: (data) => {
          /** A response a newer preview replaced changes nothing, the draft least of all. */
          if (token !== latest.current) {
            return;
          }
          running.current = false;
          if (retrying) {
            setPreviewFailure(undefined);
          }
          setPreview(data);
          setPublished(data?.published === true);
          /** Only a field this preview did not send shows the stored value; a sent one shows the author's edit. */
          if (existing != null && stored == null && data?.card != null) {
            const held = {
              category: body.card.category === undefined ? (data.card.category ?? '') : null,
              tags: body.card.tags === undefined ? (data.card.tags ?? []).join(', ') : null,
            };
            setStored(held);
            setDraft((current) => ({
              ...current,
              category: held.category ?? current.category,
              tags: held.tags ?? current.tags,
            }));
          }
        },
        onError: (error) => {
          if (token !== latest.current) {
            return;
          }
          running.current = false;
          const { code, findings: found = [], listingId: other } = readFailure(error);
          if (code === ListingErrorCodes.ALREADY_LISTED && other && !existing) {
            setListingId(other);
            review(other);
            return;
          }
          const retryable = canRetryError(error) && isTransient(error);
          setPreviewFailure({
            key: code ? marketplaceErrorKey(error) : 'com_marketplace_preview_error',
            findings: found,
            transient: retryable,
            retried: retrying && retryable,
          });
        },
      },
    );
  };

  /** The latest dry run, so the effect below re-runs on edits only and still previews current input. */
  const rerun = useRef(review);
  rerun.current = review;

  /** The digest covers the changelog, so an edit after the preview drops it and re-runs the dry run. */
  useEffect(() => {
    if (step !== 'review') {
      return;
    }
    if (changelog === previewed.current) {
      /* An edit reverted inside the debounce cleared the preview and cancelled the timer: preview again. */
      if (held.current != null || running.current) {
        return;
      }
      const restore = setTimeout(() => rerun.current(), 0);
      return () => clearTimeout(restore);
    }
    latest.current++;
    running.current = false;
    setPreview(undefined);
    setPreviewFailure(undefined);
    const timer = setTimeout(() => rerun.current(), 400);
    return () => clearTimeout(timer);
  }, [changelog, step]);

  /** Retries the sharing the server could not apply; the dialog is not done until this settles. */
  const share = async (id: string) => {
    setShared('pending');
    try {
      await permissions.mutateAsync({
        resourceType: ResourceType.LISTING,
        resourceId: id,
        data: {
          updated: [],
          removed: [],
          public: true,
          publicAccessRoleId: AccessRoleIds.LISTING_VIEWER,
        },
      });
      setShared('applied');
    } catch {
      setShared('failed');
    } finally {
      void invalidateListings(queryClient);
    }
  };

  const submit = () => {
    setFailure(undefined);
    const audience: ListingAudience = visibility === 'tenant' ? 'tenant' : 'private';
    const body = {
      ...buildBody(listingId),
      ...(choosing && { audience }),
      previewDigest: preview?.digest,
    };
    const handlers = {
      onSuccess: (data: TPublishListingResponse) => {
        setResult(data);
        setStep('done');
        if (data.shared != null && data.listingState === 'published') {
          setShared(data.shared ? 'applied' : 'failed');
        }
      },
      onError: (error: unknown) => {
        const { code, findings: found = [], listingId: existing } = readFailure(error);
        if (code === ListingErrorCodes.WARNINGS_UNACKNOWLEDGED) {
          setPreview((current) => current && { ...current, warnings: found });
          setAcknowledged(false);
          setStep('review');
        } else if (code === ListingErrorCodes.PREVIEW_CHANGED) {
          review(listingId);
          setPreviewFailure({
            key: marketplaceErrorKey(error),
            findings: [],
            transient: false,
            retried: false,
          });
        } else if (code === ListingErrorCodes.ALREADY_LISTED && existing && !versionMode) {
          setListingId(existing);
          review(existing);
        } else {
          setFailure({ key: marketplaceErrorKey(error), findings: found });
        }
      },
    };
    /** The promises settle even if the wizard remounts, which a per-call callback would not survive. */
    const request = listingId
      ? publishVersion.mutateAsync({ listingId, ...body })
      : publish.mutateAsync({ source: { type: PUBLISH_SOURCE[kind], id: sourceId }, ...body });
    request.then(handlers.onSuccess, handlers.onError);
  };

  const next = () => {
    setFailure(undefined);
    if (step === 'details') {
      review();
      return;
    }
    setStep('visibility');
  };
  const back = () => {
    latest.current++;
    setPreviewFailure(undefined);
    setStep(step === 'visibility' ? 'review' : 'details');
  };

  const submitting = step === lastStep;
  const approved = result?.reviewState === 'approved';
  const titles: Record<Step, TranslationKeys> = {
    details: 'com_marketplace_step_details',
    review: versionMode ? 'com_marketplace_step_review_version' : 'com_marketplace_step_review',
    visibility: 'com_marketplace_step_audience',
    done: versionMode ? 'com_marketplace_publish_version' : 'com_marketplace_publish',
  };
  const title = localize(titles[step]);
  let outcome: TranslationKeys = 'com_marketplace_result_pending';
  if (approved && choosing) {
    outcome =
      visibility === 'private'
        ? 'com_marketplace_result_private'
        : 'com_marketplace_result_published';
  } else if (approved) {
    outcome = 'com_marketplace_result_version_published';
  } else if (versionMode) {
    outcome = 'com_marketplace_result_version_pending';
  }
  let hint: TranslationKeys | undefined;
  if (shared === 'applied') {
    hint = 'com_marketplace_shared_tenant';
  } else if (choosing && !approved && visibility !== 'private') {
    hint =
      visibility === 'tenant'
        ? 'com_marketplace_tenant_after_approval'
        : 'com_marketplace_share_after_approval';
  }
  const live = result?.slug != null && result.listingState === 'published';

  let main;
  if (step === 'details') {
    main = <DetailsStep draft={draft} onChange={setDraft} tagsInvalid={parsed.invalid} />;
  } else if (step === 'review') {
    main = (
      <ReviewStep
        kind={kind}
        draft={draft}
        tags={parsed.tags}
        preview={preview}
        versionMode={versionMode}
        changelog={changelog}
        onChangelog={setChangelog}
        loading={dryRun.isLoading && !previewFailure?.transient}
        failure={
          previewFailure && (
            <ErrorCard
              message={
                <>
                  <p>{localize(previewFailure.key)}</p>
                  {previewFailure.findings.length > 0 && (
                    <FindingsList findings={previewFailure.findings} />
                  )}
                </>
              }
              manualRetryFailed={previewFailure.retried}
              action={
                previewFailure.transient
                  ? {
                      label: localize('com_marketplace_retry_preview'),
                      'aria-busy': dryRun.isLoading,
                      onClick: () => review(listingId, true),
                    }
                  : undefined
              }
            />
          )
        }
        acknowledged={acknowledged}
        onAcknowledge={setAcknowledged}
      />
    );
  } else if (step === 'visibility') {
    main = (
      <VisibilityStep
        value={visibility}
        onChange={setVisibility}
        canShareEveryone={canShareEveryone}
        canShare={canShare}
      />
    );
  } else {
    main = (
      <div className="flex flex-col gap-4">
        <Alert variant={approved ? 'success' : 'info'} role="status">
          <div className="flex items-center gap-1.5">
            <span>{localize(outcome)}</span>
            {hint && <InfoHoverCard icon="info" text={localize(hint)} />}
          </div>
        </Alert>
        <CapabilityList capabilities={result?.capabilities ?? []} />
        {live && result?.slug && (
          <Button asChild variant="outline" className="self-start">
            <GuardedLink to={listingPath(result.slug)} onClick={onClose}>
              {localize('com_marketplace_view_listing')}
            </GuardedLink>
          </Button>
        )}
        {approved && visibility === 'shared' && result && (
          <>
            <Button type="button" variant="outline" onClick={() => setSharing(true)}>
              {localize('com_marketplace_choose_audience')}
            </Button>
            <GenericGrantAccessDialog
              open={sharing}
              onOpenChange={setSharing}
              resourceDbId={result.listingId}
              resourceId={result.listingId}
              resourceName={draft.name}
              resourceType={ResourceType.LISTING}
              scopeType={scope}
              canSharePublic={canShareEveryone}
              onGrantAccess={() => void invalidateListings(queryClient)}
            />
          </>
        )}
        {shared === 'failed' && (
          <Alert variant="warning">{localize('com_marketplace_share_failed')}</Alert>
        )}
      </div>
    );
  }

  const error = failure && (
    <Alert variant="error" className="mt-4">
      <div>
        <p className="font-medium">{localize('com_marketplace_result_failed')}</p>
        <p>{localize(failure.key)}</p>
        {failure.findings.length > 0 && <FindingsList findings={failure.findings} />}
      </div>
    </Alert>
  );

  /** A failed share keeps the dialog open on a retry of the share alone; Done waits for it. */
  const doneAction =
    shared === 'failed' && result ? (
      <Button type="button" disabled={pending} onClick={() => void share(result.listingId)}>
        {pending && <Spinner className="size-4" />}
        {localize('com_marketplace_share_retry')}
      </Button>
    ) : (
      <OGDialogClose asChild>
        <Button type="button" disabled={shared === 'pending'}>
          {shared === 'pending' && <Spinner className="size-4" />}
          {localize('com_ui_done')}
        </Button>
      </OGDialogClose>
    );

  return (
    <Dialog
      title={title}
      showCancelButton={step !== 'done' || shared === 'failed'}
      cancelDisabled={pending}
      main={
        <>
          {main}
          {step !== 'done' && error}
        </>
      }
      leftButtons={
        step === 'details' || step === 'done' ? undefined : (
          <Button type="button" variant="outline" onClick={back} disabled={pending}>
            {localize('com_ui_back')}
          </Button>
        )
      }
      selection={
        step === 'done' ? (
          doneAction
        ) : (
          <Button
            type="button"
            variant={submitting ? 'submit' : 'default'}
            disabled={
              pending ||
              (step === 'details' && (draft.name.trim() === '' || parsed.invalid)) ||
              (step === 'review' && (blocked || dryRun.isLoading)) ||
              (step === 'visibility' && warned && !acknowledged)
            }
            onClick={submitting ? submit : next}
          >
            {pending && <Spinner className="size-4" />}
            {submitting
              ? localize(
                  versionMode ? 'com_marketplace_submit_version' : 'com_marketplace_submit_listing',
                )
              : localize('com_ui_continue')}
          </Button>
        )
      }
    />
  );
}

/** Publishes a prompt, skill, MCP server or agent: details, review, visibility, then submit. */
export default function PublishDialog({
  open,
  onOpenChange,
  triggerRef,
  ...props
}: PublishDialogProps) {
  /** A fresh wizard per opening: the state of an earlier run never greets the next one. */
  const [opened, setOpened] = useState(open);
  const [session, setSession] = useState(0);
  if (open !== opened) {
    setOpened(open);
    if (open) {
      setSession((value) => value + 1);
    }
  }
  return (
    <OGDialog open={open} onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <Wizard key={session} {...props} onClose={() => onOpenChange(false)} />
    </OGDialog>
  );
}
