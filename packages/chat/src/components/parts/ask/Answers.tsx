import { useLocalize } from '@librechat/client';
import type { Agents } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import { localizeQuestion } from './remote';

/**
 * What an agent asked, each question with its answer under it. The settled tool card draws it, and
 * so does a page that shows an answer it has just sent.
 */
export default function AnsweredQuestions({
  question,
  questions,
  answer,
  answers,
  failed = false,
}: {
  question?: Agents.AskUserQuestionRequest;
  /** The questions of a batch, which takes the place of `question`. */
  questions?: Agents.AskUserQuestionBatchItem[];
  answer?: string;
  /** The answers of a batch by question id. */
  answers?: Record<string, string>;
  /** The question never reached anybody, so a missing answer is not remarked on. */
  failed?: boolean;
}): ReactNode {
  const localize = useLocalize();
  if (questions == null) {
    return (
      <QuestionBody
        question={question?.question ?? ''}
        description={question?.description}
        answer={answer}
        options={question?.options}
        multiSelect={question?.multiSelect}
        failed={failed}
      />
    );
  }
  return questions
    .map((item) => localizeQuestion(item, localize))
    .map((item, index) => (
      <div key={item.id} className={index > 0 ? 'border-border-inset border-t pt-4' : undefined}>
        {item.header != null && (
          <p className="text-text-secondary mb-1 text-xs font-medium">{item.header}</p>
        )}
        <QuestionBody
          question={item.question}
          description={item.description}
          answer={answers?.[item.id]}
          options={item.options}
          multiSelect={item.multiSelect}
          failed={failed}
        />
      </div>
    ));
}

/**
 * One question and its answer. Every text slot here is authored, by the model
 * or by the user, so line breaks are content, not whitespace: `pre-wrap`
 * keeps a numbered or paragraphed answer legible instead of collapsing it into
 * one wall of text. The answer sits under its own label behind a rule rather
 * than running on from it, so the eye can find where the reply starts.
 */
function QuestionBody({
  question,
  description,
  answer,
  options,
  multiSelect,
  failed,
}: {
  question: string;
  description?: string;
  answer?: string;
  options?: Agents.AskUserQuestionRequest['options'];
  multiSelect?: boolean;
  failed: boolean;
}) {
  const localize = useLocalize();
  return (
    <div className="min-w-0">
      {question.length > 0 && (
        <p className="text-text-primary text-sm leading-relaxed font-medium [overflow-wrap:anywhere] whitespace-pre-wrap">
          {question}
        </p>
      )}
      {description != null && description.length > 0 && (
        <p className="text-text-secondary mt-1 text-sm leading-relaxed [overflow-wrap:anywhere] whitespace-pre-wrap">
          {description}
        </p>
      )}
      {typeof answer === 'string' && (
        <div className="border-border-medium mt-2.5 border-s-2 ps-3">
          <p className="text-text-secondary text-xs font-medium">
            {localize('com_ui_you_answered')}
          </p>
          <p className="text-text-primary mt-0.5 text-sm leading-relaxed [overflow-wrap:anywhere] whitespace-pre-wrap">
            {formatAnswerLabel({ question, options, multiSelect }, answer)}
          </p>
        </div>
      )}
      {typeof answer !== 'string' && !failed && (
        <p className="text-text-secondary mt-2.5 text-sm italic">
          {localize('com_ui_question_unanswered')}
        </p>
      )}
    </div>
  );
}

/**
 * Prefer the picked option's label over its wire value when they differ.
 * Multi-select answers are option values joined by ", ". Map the segments
 * back to labels only when EVERY segment matches an option: values may
 * legally contain ", " themselves, and a partial mapping could mis-split
 * such a value into fragments that relabel as options the user never
 * picked. When any segment misses, show the raw answer untouched.
 */
function formatAnswerLabel(question: Agents.AskUserQuestionRequest, answer: string): string {
  const exactLabel = question.options?.find((option) => option.value === answer)?.label;
  if (exactLabel != null || question.multiSelect !== true || question.options == null) {
    return exactLabel ?? answer;
  }
  const labels = answer
    .split(', ')
    .map((segment) => question.options?.find((option) => option.value === segment)?.label);
  return labels.every((label) => label != null) ? labels.join(', ') : answer;
}
