import { useMemo } from 'react';
import { X, Check, Pencil, MessageSquare } from 'lucide-react';
import type { ReactNode, ReactElement, ComponentType } from 'react';
import type { Agents } from 'librechat-data-provider';
import type { ApprovalPreview } from '../../core/parts/approval';
import { approvalDescriptionKey } from '../../core/parts/approval';
import ToolIcon, { getToolIconType } from '../parts/ToolIcon';
import DiffView, { parseUnifiedDiff } from '../parts/DiffView';
import { useApprovalContext } from './context';
import { classes } from '../parts/classes';

/** Copy for the approval surfaces. A method, so a host localize typed with its own key union
 *  still fits. The keys passed here come from these components. */
export type ApprovalReviewCopy = {
  translate(key: string, values?: Record<string, string | number>): string;
}['translate'];

type DecisionType = Agents.ToolApprovalDecisionType;

const KIND_LABELS: Record<ApprovalPreview['kind'], string> = {
  command: 'com_ui_proposed_command',
  create: 'com_ui_proposed_contents',
  edit: 'com_ui_proposed_replacements',
  generic: 'com_ui_proposed_arguments',
};

function previewTitle(preview: ApprovalPreview, localize: ApprovalReviewCopy): string {
  if (preview.kind === 'command') return localize('com_ui_review_run_command');
  if (preview.skill != null) return localize('com_ui_review_improve_skill', { 0: preview.skill });
  if (preview.kind === 'create') {
    return preview.target
      ? localize('com_ui_review_create_file', { 0: preview.target })
      : localize('com_ui_review_create_file_generic');
  }
  if (preview.kind === 'edit') {
    return preview.target
      ? localize('com_ui_review_edit_file', { 0: preview.target })
      : localize('com_ui_review_edit_file_generic');
  }
  return preview.toolName;
}

/** What a recorded decision puts in the card's mark, in place of the tool's own icon. */
const DECISION_MARK: Record<DecisionType, ComponentType<{ className?: string }>> = {
  approve: Check,
  reject: X,
  edit: Pencil,
  respond: MessageSquare,
};

/** Approving and rejecting take the status tones; a decision that hands the call back changed,
 *  or answers in its place, keeps the neutral fill. */
const DECISION_MARK_TONE: Record<DecisionType, string> = {
  approve: 'bg-status-success-subtle text-status-success',
  reject: 'bg-status-error-subtle text-status-error',
  edit: 'bg-surface-tertiary text-text-primary',
  respond: 'bg-surface-tertiary text-text-primary',
};

/**
 * The tile that leads a card: the tool's icon while the call waits, and the decision once one is
 * recorded, so a long batch shows at a glance which calls are still open. Decorative, since the
 * pressed control under the preview already says the decision in words.
 */
export function ActionMark({
  toolName,
  skill = false,
  decision,
}: {
  toolName: string;
  /** A write to a skill's files, marked with the skill icon rather than the file tool's. */
  skill?: boolean;
  decision: DecisionType | undefined;
}): ReactElement {
  const Decided = decision == null ? null : DECISION_MARK[decision];
  return (
    <span
      aria-hidden="true"
      className={classes(
        'duration-theme-fast flex size-8 shrink-0 items-center justify-center rounded-sm transition-colors motion-reduce:transition-none',
        decision == null ? 'bg-surface-tertiary' : DECISION_MARK_TONE[decision],
      )}
    >
      {Decided == null ? (
        <ToolIcon type={skill ? 'skill' : getToolIconType(toolName)} />
      ) : (
        <Decided
          key={decision}
          className="animate-in fade-in-0 zoom-in-75 size-4 duration-150 ease-out motion-reduce:animate-none"
        />
      )}
    </span>
  );
}

export type ApprovalCardProps = {
  actionId: string;
  toolCallId: string;
  toolName: string;
  preview: ApprovalPreview;
  localize: ApprovalReviewCopy;
  /** The call's place in a batch, shown before its title. Omitted for a single call. */
  index?: number;
  /** The decision controls, or the notice that stands in for them. */
  children: ReactNode;
};

/**
 * One paused call as a card: a mark and title with the call's description, a captioned preview
 * of what it will do, and the host's decision controls under it. The review panel stacks these
 * in its tray; pages that review a paused run draw the same card on their own.
 */
export default function ApprovalCard({
  actionId,
  toolCallId,
  toolName,
  preview,
  localize,
  index,
  children,
}: ApprovalCardProps): ReactElement {
  const { getDecision } = useApprovalContext();
  const descriptionKey = approvalDescriptionKey(preview.description);
  const description = descriptionKey != null ? localize(descriptionKey) : preview.description;
  const titleId = `approval-${toolCallId}`;
  /** A batch that spent its preview budget leaves an empty body, which reads as no arguments. */
  const diff = useMemo(
    () => (preview.skill != null && preview.body ? parseUnifiedDiff(preview.body) : undefined),
    [preview.skill, preview.body],
  );
  /** A skill's title already names it, so its folder and the generic ask add nothing. */
  const skillFolder = preview.skill != null ? `skills/${preview.skill}/` : undefined;
  const target =
    skillFolder != null && preview.target?.startsWith(skillFolder)
      ? preview.target.slice(skillFolder.length)
      : preview.target;
  return (
    <section
      aria-labelledby={titleId}
      className="border-border-light bg-surface-primary-alt rounded-theme-surface shrink-0 overflow-hidden border"
    >
      <div className="flex items-start gap-3 p-3">
        <ActionMark
          toolName={toolName}
          skill={preview.skill != null}
          decision={getDecision(actionId, toolCallId)?.decision}
        />
        <div className="flex min-h-8 min-w-0 flex-1 flex-col justify-center gap-0.5">
          <h3 id={titleId} className="text-text-primary text-sm font-medium wrap-anywhere">
            {index != null && (
              <span className="text-text-secondary font-normal tabular-nums">{`${index + 1}. `}</span>
            )}
            {previewTitle(preview, localize)}
          </h3>
          {!!description && preview.skill == null && (
            <p className="text-text-secondary text-sm wrap-anywhere">
              <bdi>{description}</bdi>
            </p>
          )}
          {preview.workspace && (
            <p className="text-text-secondary text-xs wrap-anywhere">
              {localize('com_ui_code_workspace')}: <bdi>{preview.workspace}</bdi>
            </p>
          )}
        </div>
      </div>
      <div className="border-border-light border-y">
        <div className="text-text-secondary flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-3 pt-2 pb-1 text-xs">
          {diff != null && target ? (
            <>
              <span className="sr-only">{localize(KIND_LABELS[preview.kind])}</span>
              <bdi className="min-w-0 font-medium wrap-anywhere">{target}</bdi>
              {/* The signed counts read left to right in every locale; the wrapper keeps the
                  row's own direction, so they still sit at its far end. */}
              <span className="ms-auto tabular-nums" aria-hidden="true">
                <span dir="ltr" className="flex gap-1.5">
                  <span className="text-status-success">+{diff.additions}</span>
                  <span className="text-status-error">-{diff.deletions}</span>
                </span>
              </span>
              <span className="sr-only">
                {localize('com_ui_diff_stats', { 0: diff.additions, 1: diff.deletions })}
              </span>
            </>
          ) : (
            <span className="font-medium">{localize(KIND_LABELS[preview.kind])}</span>
          )}
        </div>
        {diff != null ? (
          <DiffView parsed={diff} frame="inset" />
        ) : (
          <pre
            /* Commands, code and JSON read left to right in every locale; the empty-state
             * sentence follows the page. */
            dir={preview.body ? 'ltr' : undefined}
            className="text-text-primary max-h-52 overflow-auto px-3 pt-0.5 pb-2.5 font-mono text-xs leading-5 break-words whitespace-pre-wrap"
          >
            {preview.body || localize('com_ui_no_arguments')}
          </pre>
        )}
        {preview.truncated && (
          <p className="text-text-secondary border-border-light border-t px-3 py-1.5 text-xs">
            {localize('com_ui_preview_truncated')}
          </p>
        )}
      </div>
      <div className="p-3">{children}</div>
    </section>
  );
}
