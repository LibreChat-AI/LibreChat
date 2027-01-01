import { memo, useEffect, useMemo, useRef } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { Button, MorphIcon, TooltipAnchor } from '@librechat/client';
import { ChevronDown, ShieldQuestion, TriangleAlert } from 'lucide-react';
import { ChevronDown as ChevronDownNode, ChevronUp as ChevronUpNode } from 'lucide';
import type { RefObject, ReactNode, ReactElement, MemoExoticComponent } from 'react';
import type { Agents } from 'librechat-data-provider';
import type { ApprovalPreview } from '../../core/parts/approval';
import type { MessagePartsHost } from '../../react/host';
import type { ApprovalReviewCopy } from './Card';
import {
  asksForTools,
  approvalPanelOpenFamily,
  pendingApprovalActionFamily,
} from '../../react/approval';
import { buildApprovalPreviews } from '../../core/parts/approval';
import { useApprovalContext, useResumeSubmit } from './context';
import { useComposerOverlay } from '../../react/overlay';
import { isCancelKey } from '../../core/shortcuts';
import { useSubmitFailure } from './failure';
import { classes } from '../parts/classes';
import ApprovalCard from './Card';

export type { ApprovalReviewCopy };

/** One paused call, drawn by the host's tool-approval card. */
export type ApprovalRequestRenderProps = {
  approval: NonNullable<Agents.ToolCall['approval']>;
  toolCallId: string;
  args: Agents.ToolApprovalRequest['arguments'];
  /** What a call asks for that starts later turns, and the agent that asks. */
  subscribe?: ApprovalPreview['subscribe'];
  schedule?: ApprovalPreview['schedule'];
  agent?: string;
  renderFollowChoice?: MessagePartsHost['renderFollowChoice'];
};

function usePendingToolApproval(conversationId: string) {
  const pendingAction = useAtomValue(pendingApprovalActionFamily(conversationId));
  return pendingAction?.payload.type === 'tool_approval'
    ? (pendingAction as Agents.PendingAction & {
        payload: Agents.ToolApprovalInterruptPayload;
      })
    : null;
}

const MAX_PROGRESS_DOTS = 10;

export type PendingToolApprovalPanelProps = {
  conversationId: string;
  /** The composer toggle that reopens the panel; collapsing returns focus to it. */
  triggerRef?: RefObject<HTMLButtonElement>;
  localize: ApprovalReviewCopy;
  /** The host's decision controls for one paused call. The panel draws the call's title,
   *  description and preview above them. */
  renderRequest: (props: ApprovalRequestRenderProps) => ReactNode;
  /** Passed on to the controls. The card then leaves out what the question already says. */
  renderFollowChoice?: MessagePartsHost['renderFollowChoice'];
  /** Host-drawn collapse control. Omitted, the package draws a quiet icon button. */
  renderCollapse?: (props: { onClick: () => void; label: string }) => ReactElement;
};

export const PendingToolApprovalPanel: MemoExoticComponent<
  (props: PendingToolApprovalPanelProps) => ReactNode
> = memo(function PendingToolApprovalPanel({
  conversationId,
  triggerRef,
  localize,
  renderRequest,
  renderFollowChoice,
  renderCollapse,
}: PendingToolApprovalPanelProps) {
  const pendingAction = usePendingToolApproval(conversationId);
  const [open, setOpen] = useAtom(approvalPanelOpenFamily(conversationId));
  const { getDecision, getDecisions, getStatus, isReady } = useApprovalContext();
  const { submitToolApproval } = useResumeSubmit();
  const actionId = pendingAction?.actionId;

  useEffect(() => {
    if (actionId != null) {
      setOpen(true);
    }
  }, [actionId, setOpen]);

  useComposerOverlay(conversationId, open && pendingAction != null);

  const reviews = useMemo(() => {
    if (pendingAction == null) return [];
    const configById = new Map(
      pendingAction.payload.review_configs.map((config) => [config.tool_call_id, config]),
    );
    const previews = buildApprovalPreviews(pendingAction.payload.action_requests);
    return pendingAction.payload.action_requests.map((request, index) => ({
      request,
      config: configById.get(request.tool_call_id),
      preview: previews[index],
    }));
  }, [pendingAction]);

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
    if (!open || pendingAction == null || region == null) {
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
  }, [open, pendingAction]);

  const status = getStatus(actionId ?? '');
  const failure = useSubmitFailure(
    actionId ?? '',
    status,
    'com_ui_approval_error',
    'com_ui_approval_refused',
  );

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
                  approval: {
                    actionId: pendingAction.actionId,
                    allowed_decisions: config.allowed_decisions,
                    remember_scope: config.remember_scope,
                    remember_unavailable: config.remember_unavailable,
                    description: preview.description,
                    allow_always: config.allow_always === true,
                  },
                  toolCallId: request.tool_call_id,
                  args: request.arguments,
                  subscribe: preview.subscribe,
                  schedule: preview.schedule,
                  agent: preview.agent,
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
  /** Host-drawn composer toggle. Omitted, the package draws the composer's own popover trigger,
   *  which stays lit while the panel is open. */
  renderToggle?: (props: {
    ref?: RefObject<HTMLButtonElement>;
    expanded: boolean;
    onClick: () => void;
    children: ReactNode;
  }) => ReactNode;
};

export const PendingToolApprovalButton: MemoExoticComponent<
  (props: PendingToolApprovalButtonProps) => ReactNode
> = memo(function PendingToolApprovalButton({
  conversationId,
  triggerRef,
  localize,
  renderToggle,
}: PendingToolApprovalButtonProps) {
  const pendingAction = usePendingToolApproval(conversationId);
  const [open, setOpen] = useAtom(approvalPanelOpenFamily(conversationId));

  if (pendingAction == null) {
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
