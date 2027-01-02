import { memo, useContext, useMemo, useEffect, useRef } from 'react';
import { useAtom } from 'jotai';
import { Button, MorphIcon, TooltipAnchor } from '@librechat/client';
import { ChevronDown, ShieldQuestion, TriangleAlert } from 'lucide-react';
import { ChevronDown as ChevronDownNode, ChevronUp as ChevronUpNode } from 'lucide';
import type { RefObject, ReactNode, ReactElement, MemoExoticComponent } from 'react';
import type { PendingApproval, ApprovalRequestRenderProps } from './reviews';
import type { MessagePartsHost } from '../../react/host';
import type { AnsweredInField } from './Requests';
import type { ApprovalReviewCopy } from './Card';
import { asksForTools, hasToolChoice, approvalPanelOpenFamily } from '../../react/approval';
import { isAnswerable, requestProps, usePendingToolApproval, useReviews } from './reviews';
import { ResumeSubmitContext, useApprovalContext, useResumeSubmit } from './context';
import { useComposerOverlay } from '../../react/overlay';
import { isCancelKey } from '../../core/shortcuts';
import { useSubmitFailure } from './failure';
import { classes } from '../parts/classes';
import ApprovalCard from './Card';
import Requests from './Requests';

export type { ApprovalReviewCopy, ApprovalRequestRenderProps };

/** Opt-in direct decisions for a review page. A missing page transport must never fall
 * through to the surrounding conversation's resume handler. A batch that asks for tool access
 * gets `unavailable` too, because these cards cannot offer that choice. */
export function ToolApprovalRequests({
  actionId,
  payload,
  localize,
  unavailable,
}: PendingApproval & {
  localize: ApprovalReviewCopy;
  unavailable: ReactNode;
}): ReactElement {
  const transport = useContext(ResumeSubmitContext);
  const pendingAction = useMemo(() => ({ actionId, payload }), [actionId, payload]);
  const reviews = useReviews(pendingAction, true);
  const ids = new Set(reviews.map(({ request }) => request.tool_call_id));
  if (
    !transport ||
    !actionId ||
    hasToolChoice(pendingAction) ||
    !ids.size ||
    ids.has('') ||
    ids.size !== reviews.length ||
    ids.size !== payload.review_configs.length ||
    reviews.some(({ config }) => !isAnswerable(config))
  ) {
    return <>{unavailable}</>;
  }
  return (
    <Requests key={actionId} pendingAction={pendingAction} reviews={reviews} localize={localize} />
  );
}

const MAX_PROGRESS_DOTS = 10;

export type PendingToolApprovalPanelProps = AnsweredInField & {
  conversationId: string;
  /** The composer toggle that reopens the panel; collapsing returns focus to it. */
  triggerRef?: RefObject<HTMLButtonElement>;
  localize: ApprovalReviewCopy;
  /** The host's decision controls for one paused call. The panel draws the call's title,
   *  description and preview above them. With `oneClick` only for a stop that asks for tools. */
  renderRequest: (props: ApprovalRequestRenderProps) => ReactNode;
  /** Passed on to the controls. The card then leaves out what the question already says. */
  renderFollowChoice?: MessagePartsHost['renderFollowChoice'];
  /** Host-drawn collapse control. Omitted, the package draws a quiet icon button. */
  renderCollapse?: (props: { onClick: () => void; label: string }) => ReactElement;
  /** One press on Approve or Reject decides and sends, with the package's own controls in place of
   *  `renderRequest`. The panel then takes room in the column above the message field, where the
   *  host has to put it, and does not float over the thread. */
  oneClick?: boolean;
};

/** @deprecated For independent reviews use ToolApprovalRequests. The composer can opt in with
 * oneClick during the compatibility release. */
export const PendingToolApprovalPanel: MemoExoticComponent<
  (props: PendingToolApprovalPanelProps) => ReactNode
> = memo(function PendingToolApprovalPanel({
  conversationId,
  triggerRef,
  localize,
  renderRequest,
  renderFollowChoice,
  renderCollapse,
  oneClick = false,
  ...field
}: PendingToolApprovalPanelProps) {
  const pendingAction = usePendingToolApproval(conversationId);
  const [open, setOpen] = useAtom(approvalPanelOpenFamily(conversationId));
  const { getDecision, getDecisions, getStatus, isReady } = useApprovalContext();
  const { submitToolApproval } = useResumeSubmit();
  const actionId = pendingAction?.actionId;
  const direct = oneClick && !hasToolChoice(pendingAction);

  useEffect(() => {
    if (actionId != null) {
      setOpen(true);
    }
  }, [actionId, setOpen]);

  useComposerOverlay(conversationId, open && !direct && pendingAction != null);

  const reviews = useReviews(pendingAction, direct);

  const regionRef = useRef<HTMLDivElement>(null);
  const collapseRef = useRef<() => void>(() => undefined);

  /** Collapsing unmounts the focused control, so focus goes back to the
   *  toggle rather than falling to the page. Decisions and drafts are kept. */
  collapseRef.current = () => {
    setOpen(false);
    triggerRef?.current?.focus();
  };

  useEffect(() => {
    const region = regionRef.current;
    if (!open || direct || pendingAction == null || region == null) {
      return undefined;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      const isComposing = event.isComposing || event.key === 'Process' || event.keyCode === 229;
      if (!isCancelKey(event) || isComposing) {
        return;
      }
      event.preventDefault();
      collapseRef.current();
    };
    region.addEventListener('keydown', onKeyDown);
    return () => region.removeEventListener('keydown', onKeyDown);
  }, [open, direct, pendingAction]);

  const status = getStatus(actionId ?? '');
  const failure = useSubmitFailure(
    actionId ?? '',
    status,
    'com_ui_approval_error',
    'com_ui_approval_refused',
  )?.text;

  /** These have a place in the chat to go to, so they are never folded away. Nothing of one stop may
   *  be left in the next. */
  if (direct && pendingAction != null) {
    if (reviews.length === 0) return null;
    return (
      <Requests
        key={actionId}
        pendingAction={pendingAction}
        reviews={reviews}
        localize={localize}
        {...field}
      />
    );
  }

  if (!open || pendingAction == null) {
    return null;
  }

  const collapse = () => collapseRef.current();

  const decisions = getDecisions(pendingAction.actionId);
  const locked = status === 'submitting' || status === 'submitted' || status === 'expired';

  const batch = reviews.length > 1;
  /** One dot per call while they fit beside the count; a longer batch is said by the count alone,
   *  so the footer never pushes Continue out of the panel. */
  const dots = batch && reviews.length <= MAX_PROGRESS_DOTS;

  return (
    <div
      id="pending-tool-approval-panel"
      /* The absolute review layer spans the composer width, but only its card
       * is painted and interactive. Let the thread receive clicks through the
       * transparent remainder of the layer. */
      ref={regionRef}
      className="pointer-events-none absolute bottom-28 z-10 w-full"
      role="region"
      aria-labelledby="pending-tool-approval-title"
      aria-live="polite"
    >
      {/* A tray that holds one card per paused call: the tray carries the panel's own header and
          footer, and each card is one decision drawn on the tray's fill. The tray shares the
          composer's large-surface corner. */}
      <div className="popover border-border-light bg-surface-secondary rounded-theme-surface-lg animate-in fade-in-0 slide-in-from-bottom-1 pointer-events-auto flex max-h-[70vh] flex-col gap-2 border p-2 shadow-lg duration-150 ease-out motion-reduce:animate-none">
        <div className="flex shrink-0 items-center justify-between gap-2 ps-3.25 pe-2.25">
          <div className="flex min-w-0 items-center gap-2">
            <ShieldQuestion className="text-text-secondary size-3.5 shrink-0" aria-hidden="true" />
            <p
              id="pending-tool-approval-title"
              className="text-text-secondary text-xs font-medium wrap-anywhere"
            >
              {localize(batch ? 'com_ui_review_actions' : 'com_ui_review_action', {
                0: reviews.length,
              })}
            </p>
          </div>
          <TooltipAnchor
            description={localize('com_ui_collapse')}
            side="top"
            render={
              renderCollapse != null ? (
                renderCollapse({
                  onClick: collapse,
                  label: localize('com_ui_collapse'),
                })
              ) : (
                <Button
                  type="button"
                  variant="quiet"
                  size="icon-xs"
                  aria-label={localize('com_ui_collapse')}
                  onClick={collapse}
                >
                  <ChevronDown className="size-4" aria-hidden="true" />
                </Button>
              )
            }
          />
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto">
          {reviews.map(({ request, config, preview }, index) => (
            <ApprovalCard
              key={request.tool_call_id}
              actionId={pendingAction.actionId}
              toolCallId={request.tool_call_id}
              toolName={request.name}
              preview={preview}
              asksTools={renderFollowChoice != null && asksForTools(preview)}
              localize={localize}
              index={batch ? index : undefined}
            >
              {config != null ? (
                renderRequest({
                  ...requestProps(pendingAction.actionId, { request, config, preview }, config),
                  renderFollowChoice,
                })
              ) : (
                <p className="text-text-warning flex items-center gap-1.5 text-xs" role="alert">
                  <TriangleAlert className="size-4 shrink-0" aria-hidden="true" />
                  {localize('com_ui_approval_unavailable')}
                </p>
              )}
            </ApprovalCard>
          ))}
        </div>
        {failure && (
          <p
            className="text-text-warning flex shrink-0 items-start gap-1.5 px-3.25 pt-1 text-xs"
            role="alert"
          >
            <TriangleAlert className="size-4 shrink-0" aria-hidden="true" />
            {failure}
          </p>
        )}
        <div className="flex shrink-0 items-center justify-between gap-3 ps-3.25">
          <div className="flex min-w-0 items-center gap-2">
            {dots && (
              <span className="flex shrink-0 items-center gap-1" aria-hidden="true">
                {reviews.map(({ request }) => (
                  <span
                    key={request.tool_call_id}
                    className={classes(
                      'duration-theme-fast size-1.5 rounded-full transition-colors motion-reduce:transition-none',
                      getDecision(pendingAction.actionId, request.tool_call_id) != null
                        ? 'bg-text-primary'
                        : 'bg-border-heavy',
                    )}
                  />
                ))}
              </span>
            )}
            <span className="text-text-secondary text-xs">
              {localize('com_ui_decisions_selected', {
                0: decisions.length,
                1: reviews.length,
              })}
            </span>
          </div>
          <Button
            type="button"
            size="compact"
            variant="submit"
            disabled={!isReady(pendingAction.actionId) || locked}
            onClick={() => submitToolApproval(pendingAction.actionId)}
          >
            {status === 'submitting' ? localize('com_ui_submitting') : localize('com_ui_continue')}
          </Button>
        </div>
      </div>
    </div>
  );
});

export type PendingToolApprovalButtonProps = {
  conversationId: string;
  triggerRef?: RefObject<HTMLButtonElement>;
  localize: ApprovalReviewCopy;
  /** When the panel uses direct cards for ordinary calls, keep the toggle only for stops that fall
   *  back to today's collapsible panel. */
  oneClick?: boolean;
  /** Host-drawn composer toggle. Omitted, the package draws the composer's own popover trigger,
   *  which stays lit while the panel is open. */
  renderToggle?: (props: {
    ref?: RefObject<HTMLButtonElement>;
    expanded: boolean;
    onClick: () => void;
    children: ReactNode;
  }) => ReactNode;
};

/** @deprecated The direct panel stays visible without a toggle. Kept for one release. */
export const PendingToolApprovalButton: MemoExoticComponent<
  (props: PendingToolApprovalButtonProps) => ReactNode
> = memo(function PendingToolApprovalButton({
  conversationId,
  triggerRef,
  localize,
  oneClick = false,
  renderToggle,
}: PendingToolApprovalButtonProps) {
  const pendingAction = usePendingToolApproval(conversationId);
  const [open, setOpen] = useAtom(approvalPanelOpenFamily(conversationId));

  if (pendingAction == null || (oneClick && !hasToolChoice(pendingAction))) {
    return null;
  }

  const count = pendingAction.payload.action_requests.length;
  const onClick = () => setOpen((current) => !current);
  const content = (
    <>
      <ShieldQuestion className="size-4" aria-hidden="true" />
      <span>
        {localize(count === 1 ? 'com_ui_review_action' : 'com_ui_review_actions', { 0: count })}
      </span>
      <MorphIcon icon={open ? ChevronDownNode : ChevronUpNode} className="size-3.5" />
    </>
  );
  if (renderToggle != null) {
    return renderToggle({ ref: triggerRef, expanded: open, onClick, children: content });
  }
  return (
    <Button
      ref={triggerRef}
      type="button"
      shape="round"
      variant="composer-trigger"
      aria-expanded={open}
      aria-controls="pending-tool-approval-panel"
      onClick={onClick}
      data-testid="pending-tool-approval-button"
    >
      {content}
    </Button>
  );
});
