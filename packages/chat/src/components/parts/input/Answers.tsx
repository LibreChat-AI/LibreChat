import { useLocalize } from '@librechat/client';
import type {
  Agents,
  ToolInputReply,
  ToolInputField,
  ToolInputValue,
  ToolInputQuestion,
} from 'librechat-data-provider';
import type { TranslationKeys } from '@librechat/client';
import type { ReactNode } from 'react';
import { describePage, isDeclined, own } from '../../../core/parts/inputs';

type Localize = (key: TranslationKeys, options?: Record<string, string | number>) => string;

function describeValue(
  field: ToolInputField,
  value: ToolInputValue | undefined,
  localize: Localize,
): string {
  if (typeof value === 'boolean') return localize(value ? 'com_ui_yes' : 'com_ui_no');
  if (field.kind === 'select' || field.kind === 'multiselect') {
    const labels = new Map(field.options.map((option) => [option.value, option.label]));
    return [value ?? []]
      .flat()
      .map((item) => labels.get(String(item)) ?? String(item))
      .join(', ');
  }
  if (field.kind === 'text' && field.format === 'date-time' && typeof value === 'string') {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
  }
  return value == null ? '' : String(value);
}

/** What the reader answered to one question, as a list of its fields. */
export function Answers({
  question,
  reply,
}: {
  question: ToolInputQuestion;
  reply: ToolInputReply;
}): ReactNode {
  const localize = useLocalize();
  if (reply.action === 'decline') {
    return (
      <p className="text-text-secondary p-3 text-sm">{localize('com_ui_tool_input_declined')}</p>
    );
  }
  if (question.kind === 'link') {
    return (
      <p className="text-text-primary p-3 text-sm wrap-anywhere">
        {localize('com_ui_tool_input_visited', { 0: describePage(question.url).host })}
      </p>
    );
  }
  const given = question.fields.filter((field) => own(reply.content, field.name) != null);
  if (given.length === 0) {
    return <p className="text-text-secondary p-3 text-sm">{localize('com_ui_tool_input_empty')}</p>;
  }
  return (
    <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-4 gap-y-1 p-3 text-sm">
      {given.map((field) => (
        <div key={field.name} className="contents">
          <dt className="text-text-secondary wrap-anywhere">{field.label}</dt>
          <dd className="text-text-primary wrap-anywhere whitespace-pre-wrap">
            {describeValue(field, own(reply.content, field.name), localize)}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** Everything the reader answered to one tool call, oldest first, for its opened row. */
export default function AnsweredInputs({
  inputs,
  server,
}: {
  inputs: readonly Agents.ToolInputRecord[];
  server: string;
}): ReactNode {
  const localize = useLocalize();
  return inputs.map(({ actionId, form, answer }) => {
    if (!answer) return null;
    const declined = isDeclined({ actionId, form, answer });
    return (
      <div key={actionId} className="border-border-light border-b last:border-b-0">
        <p className="text-text-secondary px-3 pt-3 text-xs font-medium">
          {localize(declined ? 'com_ui_tool_input_declined_server' : 'com_ui_tool_input_answered', {
            0: server,
          })}
        </p>
        {form.questions.map((question) => {
          const reply = own(answer.replies, question.key);
          return (
            reply && (
              <div key={question.key}>
                <p className="text-text-primary px-3 pt-1 text-sm wrap-anywhere last:pb-3">
                  {question.message}
                </p>
                {!declined && <Answers question={question} reply={reply} />}
              </div>
            )
          );
        })}
      </div>
    );
  });
}
