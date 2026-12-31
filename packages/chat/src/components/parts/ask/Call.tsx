import { useCallback } from 'react';
import { cn, useLocalize } from '@librechat/client';
import { MessageCircleQuestion, TriangleAlert } from 'lucide-react';
import type { PartMetadata } from 'librechat-data-provider';
import type { CSSProperties, ReactNode } from 'react';
import { parseAskUserQuestionArgs, parseAskUserQuestionsArgs } from '../../../core/parts/questions';
import { toolPanelSpacingClassName, useToolExpansion } from '../../../react/parts/disclosure';
import { DISCLOSURE_COLLAPSE, TOOL_ROW_CLASSES } from '../rows';
import useExpandCollapse from '../useExpandCollapse';
import AskUserQuestionProgress from './Progress';
import ProgressText from '../ProgressText';
import AnsweredQuestions from './Answers';
import EmptyText from '../../EmptyText';
import Container from '../Container';

/**
 * Static rendering of a COMPLETED (or abandoned) `ask_user_question` tool call,
 * the durable record of the Q&A after the pause resolves. The generic tool card
 * is wrong here: it labels a no-output call "cancelled" and shows raw JSON args.
 * The interactive card ({@link AskUserQuestion}) renders only while the pause is
 * live; this component owns the part everywhere else (history, reload, exports).
 *
 * Settled, it is history, so it reads as one collapsed tool-call line (status
 * label plus the question itself) and opens on demand, under the same
 * `autoExpandTools` preference every other tool card follows. Answers are
 * frequently long, multi-paragraph text; left expanded they buried the reply
 * that followed them.
 */
export default function AskUserQuestionCall({
  args,
  output,
  toolCallId,
  isSubmitting = false,
  runStepStatus,
  failed = false,
  showCursor = false,
  onExpand,
}: {
  args: string | Record<string, unknown> | undefined;
  output: string;
  toolCallId?: string;
  isSubmitting?: boolean;
  runStepStatus?: PartMetadata['runStepStatus'];
  failed?: boolean;
  showCursor?: boolean;
  onExpand?: () => void;
}): ReactNode {
  const localize = useLocalize();
  const [expanded, setExpanded] = useToolExpansion(true);
  const { style: expandStyle, ref: expandRef } = useExpandCollapse(expanded);

  const toggleExpanded = useCallback(() => {
    setExpanded(!expanded);
    if (!expanded) {
      onExpand?.();
    }
  }, [expanded, onExpand, setExpanded]);

  const question = parseAskUserQuestionArgs(args);
  const batch = parseAskUserQuestionsArgs(args);
  const batchAnswers = (() => {
    if (batch == null || output.length === 0) {
      return null;
    }
    try {
      const parsed = JSON.parse(output) as { answers?: unknown };
      return parsed.answers != null && typeof parsed.answers === 'object'
        ? (parsed.answers as Record<string, string>)
        : null;
    } catch {
      return null;
    }
  })();
  const terminalFailure = failed || runStepStatus === 'failed';
  const answered =
    !terminalFailure &&
    (batch != null
      ? batch.questions.every((item) => typeof batchAnswers?.[item.id] === 'string')
      : output.length > 0);

  /**
   * While the turn is live and unanswered, the INTERACTIVE card (rendered from
   * the pendingAction's synthetic part) owns the question UI. Rendering the
   * durable record too would duplicate it with a misleading "no answer" line.
   * Until that pause actually starts (args still streaming, interrupt not yet
   * delivered) the progress card fills the gap. Once the user answers, the
   * submit handler stamps `output` onto this part, so the record takes over
   * immediately; an abandoned pause only shows its "no answer" state after
   * the turn is no longer submitting.
   */
  if (!answered && !terminalFailure && runStepStatus == null && isSubmitting) {
    return <AskUserQuestionProgress args={args} toolCallId={toolCallId} />;
  }

  /**
   * The run resumes the moment the pause resolves (an answer submits, or a
   * schema-rejected call auto-retries), but its first token takes a beat to
   * arrive. Hold the streaming cursor under the settled card so the turn
   * never looks stalled between the answer and the resumed text.
   */
  const resumingCursor =
    isSubmitting && showCursor ? (
      <Container>
        <EmptyText />
      </Container>
    ) : null;

  const count = batch?.questions.length ?? 1;
  /**
   * Past tense unconditionally: a live, unanswered pause returns above, so
   * every state that reaches this header is settled: answered, abandoned
   * (the run stopped before an answer), or rejected. An abandoned pause was
   * still ASKED; it explains itself with "no answer" inside the panel, and a
   * present-tense summary would strand it as permanently in-flight now that
   * the panel starts closed. Matches `ToolCallGroup`, which settles its own
   * question header on `!isSubmitting`.
   */
  const statusLabel = (() => {
    if (terminalFailure) {
      return localize('com_ui_question_failed');
    }
    return count > 1
      ? localize('com_ui_asked_n_questions', { 0: String(count) })
      : localize('com_ui_asked');
  })();
  /** A batch is summarized by its count; a lone question is summarized by
   *  itself, so the collapsed line still says what was asked. */
  const summary = count > 1 ? undefined : (batch?.questions[0]?.question ?? question?.question);

  return (
    <>
      <div className={TOOL_ROW_CLASSES} data-testid="ask-user-question-call">
        {/* Settled row. Same disclosure, failure reveal, and line as the other
            tool cards. `failed` keeps the warning glyph; `cancelled` would
            replace it with the stop mark, which a rejected question does not use.
            A blank question keeps its empty summary slot, as this header always did. */}
        <ProgressText
          phase={terminalFailure ? 'failed' : 'completed'}
          onClick={toggleExpanded}
          inProgressText={statusLabel}
          finishedText={statusLabel}
          subtitle={summary}
          keepEmptySubtitle
          icon={
            terminalFailure ? (
              <TriangleAlert className="text-text-warning size-4 shrink-0" aria-hidden="true" />
            ) : (
              <MessageCircleQuestion
                className="text-text-secondary size-4 shrink-0"
                aria-hidden="true"
              />
            )
          }
          isExpanded={expanded}
        />
      </div>
      {/* A rejected call is the one state the reader did not ask for and
          cannot see coming. The explanation lives in the panel, which starts
          closed and is `inert` while it is, so the announcement has to sit
          outside the disclosure to reach the accessibility tree at all. */}
      {terminalFailure && (
        <span className="sr-only" role="status">
          {`${statusLabel}. ${localize('com_ui_question_failed_description')}`}
        </span>
      )}
      <div
        className={DISCLOSURE_COLLAPSE}
        style={
          {
            '--expand-rows': String(expandStyle.gridTemplateRows),
            '--expand-opacity': String(expandStyle.opacity),
            '--expand-transition': String(expandStyle.transition),
          } as CSSProperties
        }
      >
        <div className="overflow-hidden" ref={expandRef}>
          <div
            className={cn(
              toolPanelSpacingClassName,
              'border-border-light bg-surface-secondary rounded-theme-call flex w-full flex-col gap-4 border p-4',
            )}
          >
            <AnsweredQuestions
              question={question ?? undefined}
              questions={batch?.questions}
              answer={answered ? output : undefined}
              answers={batchAnswers ?? undefined}
              failed={terminalFailure}
            />
            {terminalFailure && (
              <p className="text-text-secondary text-sm leading-relaxed">
                {localize('com_ui_question_failed_description')}
              </p>
            )}
          </div>
        </div>
      </div>
      {resumingCursor}
    </>
  );
}
