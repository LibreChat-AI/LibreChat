import { useCallback, useContext, useRef } from 'react';
import { useStore } from 'jotai';
import { ChevronDown } from 'lucide-react';
import { isReportableRunStepDuration } from 'librechat-data-provider';
import {
  cn,
  Button,
  Shimmer,
  useLanguage,
  useLocalize,
  PopoverTrigger,
  disclosureChevronVariants,
} from '@librechat/client';
import type { ReactElement, ReactNode, Ref } from 'react';
import type { ToolCallPhase } from '../../core/parts/toolCallPhase';
import { PROGRESS_TEXT_CONTENT, PROGRESS_TEXT_WRAPPER, ROW_GLYPH_SLOT } from './rows';
import { ToolDisclosureKeyContext } from '../../react/parts/disclosure';
import { getRunStepDurationLabels } from '../messages/duration';
import { phaseReceipts } from '../../react/stream/receipt';
import { useKeptFocus } from '../../react/parts/memory';
import { useToolPause } from '../../react/parts/pause';
import { ElapsedTimer } from '../messages/Elapsed';
import { useToolPreparation } from './preparation';
import { QuietNote, useToolNote } from './note';
import CancelledIcon from './CancelledIcon';
import { useFailedReveal } from './reveal';
import { FOLD_ARROW } from './rows';

const wrapperClass = PROGRESS_TEXT_WRAPPER;

/** `right-0` and `max-w-full` cap the absolutely-positioned line at the message
 *  column; the label span truncates itself, so overflow stays visible for the
 *  button's focus ring. */
const contentClass = PROGRESS_TEXT_CONTENT;

const Wrapper = ({
  popover,
  rootRef,
  children,
}: {
  popover: boolean;
  rootRef: Ref<HTMLDivElement>;
  children: ReactNode;
}): ReactElement => {
  if (popover) {
    return (
      <div className={wrapperClass} ref={rootRef}>
        <PopoverTrigger asChild>
          <div className={contentClass}>{children}</div>
        </PopoverTrigger>
      </div>
    );
  }

  return (
    <div className={wrapperClass} ref={rootRef}>
      <div className={contentClass}>{children}</div>
    </div>
  );
};

export type ProgressTextProps = {
  /**
   * The card's settled state, resolved once by the caller via
   * `resolveToolCallPhase`. Replaces the former `error`+ `errorSuffix`
   * pair, which encoded three terminal states in two booleans: `error`
   * meant cancelled, a present `errorSuffix` meant failed, and every
   * consumer had to reconstruct the distinction. That shape is what let a
   * duration render beside "failed" and a live region announce "completed"
   * over a visibly failed card.
   */
  phase: ToolCallPhase;
  onClick?: () => void;
  inProgressText: string;
  finishedText: string;
  authText?: string;
  icon?: ReactNode;
  /**
   * Secondary line beside the label. An empty string is no subtitle, so a card
   * with nothing to say lays out the same as one that passes none.
   */
  subtitle?: string;
  /**
   * Counts an empty `subtitle` as present: the label stops shrinking and the
   * empty line holds its place in the row, as the settled question header
   * draws a blank question.
   */
  keepEmptySubtitle?: boolean;
  /** Total run-step lifetime, not necessarily tool execution. */
  durationMs?: number;
  toolPreparationDurationMs?: number;
  toolExecutionDurationMs?: number;
  phaseStartAt?: number;
  phaseStepId?: string;
  hasInput?: boolean;
  popover?: boolean;
  isExpanded?: boolean;
  /** Why a failed card failed ("exit code 2"), shown in place of the generic failure
   *  suffix. Plain text inside the button, so it is part of its name. */
  verdict?: string;
  timer?: ReactNode;
};

export default function ProgressText({
  phase,
  onClick,
  inProgressText,
  finishedText,
  authText,
  icon: iconProp,
  subtitle,
  keepEmptySubtitle = false,
  durationMs,
  toolPreparationDurationMs,
  toolExecutionDurationMs,
  phaseStartAt,
  phaseStepId,
  hasInput = true,
  popover = false,
  isExpanded = false,
  verdict,
  timer,
}: ProgressTextProps): ReactElement {
  const localize = useLocalize();
  /** Locale of the active translation, for the sub-10s duration decimal. */
  const language = useLanguage();
  const preparationText = useToolPreparation();
  const pause = useToolPause();
  const isRunning = phase === 'running';
  const receiptStore = useStore();
  /** Stream receipts are recorded before the matching phase reaches the message renderer. */
  const receivedAt =
    phaseStepId != null && phaseStartAt != null
      ? receiptStore.get(phaseReceipts).get(phaseStepId)?.get(phaseStartAt)
      : undefined;
  /** A server-authored phase stamp is an identity, not a browser clock origin.
   * On reconnect we can only time from local receipt, never infer cross-host skew. */
  const phaseTimer = useRef<{ stamp?: number; receivedAt: number } | null>(null);
  if (!isRunning || phaseStartAt == null) {
    phaseTimer.current = null;
  } else if (phaseTimer.current?.stamp !== phaseStartAt) {
    phaseTimer.current = { stamp: phaseStartAt, receivedAt: receivedAt ?? Date.now() };
  }
  const localPhaseStart = receivedAt ?? phaseTimer.current?.receivedAt;
  const rootRef = useRef<HTMLDivElement>(null);
  const partKey = useContext(ToolDisclosureKeyContext);
  const setRoot = useKeptFocus(partKey == null ? undefined : `row:${partKey}`, rootRef);
  /** A header above asked for its failures. This control is the disclosure
   *  every card renders, so answering here reaches a failed bash, code,
   *  memory or file card the same as a generic one: open through the card's
   *  own toggle, and, for the one row the request lets take focus, land the
   *  reader on the labeled button rather than on a wrapper. */
  const revealFailure = useCallback(
    (claimFocus: () => boolean) => {
      if (!isExpanded) {
        onClick?.();
      }
      if (!claimFocus()) {
        return;
      }
      const button = rootRef.current?.querySelector('button');
      if (button == null) {
        return;
      }
      if (typeof button.scrollIntoView === 'function') {
        button.scrollIntoView({ block: 'nearest' });
      }
      button.focus({ preventScroll: true });
    },
    [isExpanded, onClick],
  );
  useFailedReveal(phase === 'failed' && hasInput, revealFailure);

  /** Every branch below reads `phase`, so the label, the icon, the shimmer,
   *  the failure suffix and the duration cannot disagree about what state
   *  the card is in. */
  const label = phase === 'waiting' ? inProgressText : finishedText;
  const text = isRunning ? (authText ?? preparationText ?? inProgressText) : label;
  const icon = phase === 'cancelled' ? <CancelledIcon /> : (iconProp ?? null);
  const showShimmer = isRunning;
  const note = useToolNote();
  const errorSuffix = phase === 'failed' ? (note ?? localize('com_ui_failed')) : undefined;
  const hasSubtitle = keepEmptySubtitle ? subtitle != null : Boolean(subtitle);
  /**
   * Shown only on a settled, successful card. While the step is still running
   * the number would be stale the instant it rendered, and on a cancelled or
   * failed card "how long it took" is not the fact the reader needs: that
   * slot already carries the cancelled icon or the failure suffix.
   */
  const measured = toolPreparationDurationMs != null || toolExecutionDurationMs != null;
  /** The formatter rounds to tenths below ten seconds. Shorter than 50 ms reads as 0.0s. */
  const showToolCallTime =
    toolExecutionDurationMs != null &&
    Number.isFinite(toolExecutionDurationMs) &&
    toolExecutionDurationMs >= 50;
  /** Pinned beside the chevron: "2.4s (prepared in 0.3s)". */
  const durationParts =
    phase !== 'completed'
      ? []
      : [
          ...(showToolCallTime
            ? [
                {
                  label: localize('com_ui_tool_call_time'),
                  phrase: undefined,
                  duration: getRunStepDurationLabels(toolExecutionDurationMs, language),
                },
              ]
            : []),
          ...(isReportableRunStepDuration(toolPreparationDurationMs)
            ? [
                {
                  label: localize('com_ui_tool_preparation_time'),
                  phrase: 'com_ui_duration_prepared_in' as const,
                  duration: getRunStepDurationLabels(toolPreparationDurationMs, language),
                },
              ]
            : []),
          ...(!measured && isReportableRunStepDuration(durationMs)
            ? [
                {
                  label: '',
                  phrase: undefined,
                  duration: getRunStepDurationLabels(durationMs, language),
                },
              ]
            : []),
        ];

  return (
    <Wrapper popover={popover} rootRef={setRoot}>
      <Button
        type="button"
        variant="disclosure"
        className="group/disclosure"
        disabled={!hasInput}
        tabIndex={hasInput ? 0 : -1}
        onClick={hasInput ? onClick : undefined}
        aria-expanded={hasInput ? isExpanded : undefined}
      >
        {icon != null && (
          <span className={ROW_GLYPH_SLOT} aria-hidden="true">
            {icon}
          </span>
        )}
        {/* The label names the card and stays whole; a subtitle can be
            arbitrary authored text (a question, an error line), so it takes
            ALL of the shrink and ellipsizes instead of pushing the line past
            the message column. All, not most: a weighted share left the label
            a fraction of a pixel short of its text, and that fraction is
            enough for `truncate` to swap its last letters for an ellipsis.
            The pair sits in its own shrinking box so the verdict, the
            duration and the chevron after it never lose width: the box gives
            up the subtitle first, and a label wider than the box truncates at
            the box (`max-w-full`), not past the row. */}
        <span className="flex min-w-0 items-center gap-2">
          <Shimmer
            active={showShimmer}
            className={cn('max-w-full min-w-0 truncate font-medium', hasSubtitle && 'shrink-0')}
          >
            {text}
          </Shimmer>
          {hasSubtitle && (
            <span className="text-text-secondary min-w-0 shrink truncate font-normal">
              {subtitle}
            </span>
          )}
        </span>
        {/* A reason ("timed out", "exit code 2") already says the call failed,
            so it replaces the generic word instead of following it. */}
        {errorSuffix && (
          <span className="text-status-error shrink-0 font-normal">{verdict || errorSuffix}</span>
        )}
        {phase === 'waiting' && (
          <span className="text-text-secondary shrink-0 font-normal">{pause}</span>
        )}
        {phase === 'completed' && note && <QuietNote>{note}</QuietNote>}
        {/* Pinned to the row's end so every row's time and chevron line up. */}
        <span className="ms-auto flex shrink-0 items-center gap-2">
          {phase !== 'waiting' && timer}
          {timer == null && isRunning && phaseStartAt != null && localPhaseStart != null && (
            <ElapsedTimer start={localPhaseStart} />
          )}
          {durationParts.map(({ label, phrase, duration }) => (
            <span
              key={label}
              className="text-text-secondary shrink-0 text-xs font-normal tabular-nums"
            >
              <span aria-hidden="true">
                {phrase
                  ? localize(phrase, { 0: localize(duration.key, duration.values) })
                  : localize(duration.key, duration.values)}
              </span>
              <span className="sr-only">
                {label && `${label} `}
                {localize(duration.announcedKey, duration.announcedValues)}
              </span>
            </span>
          ))}
          {hasInput && (
            <ChevronDown
              className={cn(
                FOLD_ARROW,
                disclosureChevronVariants({ expanded: isExpanded }),
                'size-4 shrink-0 translate-y-[0.0625rem]',
              )}
              aria-hidden="true"
            />
          )}
        </span>
      </Button>
    </Wrapper>
  );
}
