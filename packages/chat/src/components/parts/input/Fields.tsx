import { useId } from 'react';
import { TOOL_INPUT_MAX_TEXT } from 'librechat-data-provider';
import { Checkbox, Dropdown, Input, useLocalize } from '@librechat/client';
import type { ToolInputField, ToolInputIssue, ToolInputQuestion } from 'librechat-data-provider';
import type { TranslationKeys } from '@librechat/client';
import type { ReactNode } from 'react';
import type { FieldDraft } from '../../../core/parts/inputs';
import { own, startField } from '../../../core/parts/inputs';
import { classes } from '../classes';

type Message = [key: TranslationKeys, values?: Record<string, string | number>];

/** A sentence for a limit that may have a lower end, an upper end, or both. */
function describeRange(
  keys: Record<'between' | 'min' | 'max', TranslationKeys>,
  min: number | undefined,
  max: number | undefined,
): Message {
  if (min != null && max != null) return [keys.between, { 0: min, 1: max }];
  return min != null ? [keys.min, { 0: min }] : [keys.max, { 0: max ?? 0 }];
}

function describeIssue(field: ToolInputField, issue: ToolInputIssue): Message {
  if (issue === 'length' && field.kind === 'text') {
    return describeRange(
      {
        between: 'com_ui_tool_input_length_between',
        min: 'com_ui_tool_input_length_min',
        max: 'com_ui_tool_input_length_max',
      },
      field.minLength,
      field.maxLength ?? (field.minLength == null ? TOOL_INPUT_MAX_TEXT : undefined),
    );
  }
  if (issue === 'range' && field.kind === 'number') {
    return describeRange(
      {
        between: 'com_ui_tool_input_range_between',
        min: 'com_ui_tool_input_range_min',
        max: 'com_ui_tool_input_range_max',
      },
      field.min,
      field.max,
    );
  }
  if (issue === 'count' && field.kind === 'multiselect') {
    return describeRange(
      {
        between: 'com_ui_tool_input_count_between',
        min: 'com_ui_tool_input_count_min',
        max: 'com_ui_tool_input_count_max',
      },
      field.minItems,
      field.maxItems,
    );
  }
  const messages: Partial<Record<ToolInputIssue, TranslationKeys>> = {
    email: 'com_ui_tool_input_email',
    uri: 'com_ui_tool_input_uri',
    date: 'com_ui_tool_input_date',
    number: 'com_ui_tool_input_number',
    integer: 'com_ui_tool_input_integer',
    option: 'com_ui_tool_input_option',
  };
  return [messages[issue] ?? 'com_ui_tool_input_missing'];
}

const CONTROL_TYPES = {
  email: 'email',
  uri: 'url',
  date: 'date',
  'date-time': 'datetime-local',
} as const;

function getControlType(field: ToolInputField): string {
  if (field.kind === 'number') return 'number';
  return field.kind === 'text' && field.format ? CONTROL_TYPES[field.format] : 'text';
}

/** Short controls stand side by side where there is room. */
const isShort = (field: ToolInputField): boolean =>
  field.kind === 'number' ||
  field.kind === 'select' ||
  (field.kind === 'text' && (field.format === 'date' || field.format === 'date-time'));

function Field({
  field,
  value,
  issue,
  disabled,
  onChange,
}: {
  field: ToolInputField;
  value: FieldDraft;
  issue?: ToolInputIssue;
  disabled: boolean;
  onChange: (value: FieldDraft) => void;
}): ReactNode {
  const localize = useLocalize();
  const id = useId();
  const labelId = `${id}label`;
  const issueId = `${id}issue`;
  const hintId = `${id}hint`;
  const describedBy =
    [field.description && hintId, issue && issueId].filter(Boolean).join(' ') || undefined;
  const label = (
    <>
      {field.label}
      {field.required && field.kind !== 'boolean' && (
        <span className="text-text-secondary font-normal">
          {' '}
          {localize('com_ui_tool_input_required')}
        </span>
      )}
    </>
  );
  const notes = (
    <>
      {field.description && (
        <p id={hintId} className="text-text-secondary text-xs wrap-anywhere">
          {field.description}
        </p>
      )}
      {issue && (
        <p id={issueId} className="text-text-destructive text-xs">
          {localize(...describeIssue(field, issue))}
        </p>
      )}
    </>
  );
  const shared = { 'aria-describedby': describedBy, 'aria-invalid': issue != null, disabled };

  if (field.kind === 'boolean') {
    return (
      <div className="flex flex-col gap-1.5 @sm:col-span-2">
        <div className="text-text-primary flex items-center gap-2 text-sm">
          <Checkbox
            {...shared}
            id={id}
            aria-labelledby={labelId}
            checked={value === true}
            onCheckedChange={(checked) => onChange(checked === true)}
          />
          <label id={labelId} htmlFor={id} className="min-w-0 wrap-anywhere">
            {label}
          </label>
        </div>
        {notes}
      </div>
    );
  }

  if (field.kind === 'multiselect') {
    const chosen = Array.isArray(value) ? value : [];
    return (
      <fieldset
        className="flex min-w-0 flex-col gap-1.5 @sm:col-span-2"
        aria-describedby={describedBy}
      >
        <legend className="text-text-primary mb-1.5 text-xs font-medium wrap-anywhere">
          {label}
        </legend>
        <div className="flex max-h-48 flex-wrap gap-x-4 gap-y-2 overflow-y-auto p-1">
          {field.options.map((option, index) => (
            <div
              key={option.value}
              className="text-text-primary flex max-w-full items-center gap-2 text-sm"
            >
              <Checkbox
                id={`${id}${index}`}
                disabled={disabled}
                aria-invalid={issue != null}
                aria-labelledby={`${id}${index}label`}
                checked={chosen.includes(option.value)}
                onCheckedChange={(checked) =>
                  onChange(
                    checked === true
                      ? [...chosen, option.value]
                      : chosen.filter((item) => item !== option.value),
                  )
                }
              />
              <label
                id={`${id}${index}label`}
                htmlFor={`${id}${index}`}
                className="min-w-0 wrap-anywhere"
              >
                {option.label}
              </label>
            </div>
          ))}
        </div>
        {notes}
      </fieldset>
    );
  }

  const text = typeof value === 'string' ? value : '';
  return (
    <div className={classes('flex min-w-0 flex-col gap-1.5', !isShort(field) && '@sm:col-span-2')}>
      <label
        id={labelId}
        htmlFor={id}
        className="text-text-primary text-xs font-medium wrap-anywhere"
      >
        {label}
      </label>
      {field.kind === 'select' ? (
        <Dropdown
          {...shared}
          variant="tray"
          className="w-full"
          value={text}
          onChange={onChange}
          aria-labelledby={labelId}
          placeholder={localize('com_ui_tool_input_choose')}
          options={[
            ...(field.required ? [] : [{ value: '', label: localize('com_ui_no_selection') }]),
            ...field.options.map(({ value: option, label: name }) => ({
              value: option,
              label: name,
            })),
          ]}
        />
      ) : (
        <Input
          {...shared}
          id={id}
          variant="tray"
          className="dark:scheme-dark"
          value={text}
          autoComplete="off"
          aria-required={field.required}
          type={getControlType(field)}
          step={field.kind === 'number' && !field.integer ? 'any' : undefined}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
      {notes}
    </div>
  );
}

/** The fields of a form a tool asked to have filled in. */
export default function Fields({
  question,
  values,
  issues,
  disabled,
  onChange,
}: {
  question: Extract<ToolInputQuestion, { kind: 'form' }>;
  values: Readonly<Record<string, FieldDraft>>;
  issues: Readonly<Record<string, ToolInputIssue | undefined>>;
  disabled: boolean;
  onChange: (name: string, value: FieldDraft) => void;
}): ReactNode {
  return (
    <div className="grid grid-cols-1 gap-3 px-3 pt-3 @sm:grid-cols-2">
      {question.fields.map((field) => (
        <Field
          key={field.name}
          field={field}
          disabled={disabled}
          issue={own(issues, field.name)}
          value={own(values, field.name) ?? startField(field)}
          onChange={(value) => onChange(field.name, value)}
        />
      ))}
    </div>
  );
}
