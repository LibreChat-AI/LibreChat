import {
  TOOL_INPUT_MAX_TEXT,
  checkToolInputField,
  isToolInputEmpty,
} from 'librechat-data-provider';
import type {
  Agents,
  ToolInputField,
  ToolInputIssue,
  ToolInputReply,
  ToolInputValue,
  ResponseReviewDecision,
} from 'librechat-data-provider';
import type { InputBlock, PlainTextElement } from '@slack/types';
import type { SlackBlocks } from './slack';

/** What Slack reports of one control in a window. */
export interface ReviewValue {
  value?: string;
  selected_option?: { value: string };
  selected_options?: { value: string }[];
  selected_date?: string;
  /** Seconds since 1970. */
  selected_date_time?: number;
}
export type ReviewValues = Record<string, Record<string, ReviewValue>>;

type Payload = Agents.ToolInputInterruptPayload;
type Inputs = NonNullable<ResponseReviewDecision['inputs']>;

/** Slack's own limits. A question beyond them is answered on the page. */
const MAX_HEADER = 150;
const MAX_SECTION = 3000;
const MAX_LABEL = 2000;
const MAX_TEXT = 3000;
const MAX_OPTIONS = 100;
const MAX_OPTION_LABEL = 75;

const plain = (text: string): PlainTextElement => ({ type: 'plain_text', text });
const choices = ['Yes', 'No'].map((label, index) => ({ text: plain(label), value: `${index}` }));
/** Slack cannot empty radio buttons again, so an optional yes or no has a choice for that. */
const noAnswer = { text: plain('No answer'), value: `${choices.length}` };
const blockId = (...indexes: number[]): string => `input_${indexes.join('_')}`;
const seconds = (time: string): number => Math.floor(Date.parse(time) / 1000);

export const askingServers = ({ requests }: Payload): string =>
  [...new Set(requests.map(({ request }) => request.server))].join(', ');

function describeRange(verb: string, unit: string, min?: number, max?: number): string {
  if (min != null && max != null) return `${verb} from ${min} to ${max}${unit}.`;
  return min != null ? `${verb} at least ${min}${unit}.` : `${verb} at most ${max}${unit}.`;
}

function describeIssue(field: ToolInputField, issue: ToolInputIssue): string {
  if (issue === 'length' && field.kind === 'text')
    return describeRange(
      'Enter',
      ' characters',
      field.minLength,
      field.maxLength ?? TOOL_INPUT_MAX_TEXT,
    );
  if (issue === 'range' && field.kind === 'number')
    return field.max == null
      ? `Enter a number from ${field.min}.`
      : `Enter a number ${field.min == null ? 'up' : `from ${field.min}`} to ${field.max}.`;
  if (issue === 'count' && field.kind === 'multiselect')
    return describeRange('Choose', ' options', field.minItems, field.maxItems);
  const sentences: Partial<Record<ToolInputIssue, string>> = {
    email: 'Enter an email address.',
    uri: 'Enter a full address, such as https://example.com.',
    date: 'Enter a valid date.',
    number: 'Enter a number.',
    integer: 'Enter a whole number.',
    option: 'Choose one of the options.',
  };
  return sentences[issue] ?? 'This field is required.';
}

/** What the field expects, said below it before anything is wrong. */
function describeField(field: ToolInputField): string {
  const notes = field.description ? [field.description] : [];
  if (field.kind === 'number' && (field.min != null || field.max != null))
    notes.push(describeIssue(field, 'range'));
  if (field.kind === 'multiselect' && (field.minItems != null || field.maxItems != null))
    notes.push(describeIssue(field, 'count'));
  return notes.join(' ');
}

/** The control for a field, filled with the value its tool suggested, or nothing if Slack has none. */
function createControl(field: ToolInputField): InputBlock['element'] | undefined {
  const isSuggested = field.default != null && !checkToolInputField(field, field.default);
  const base = { action_id: 'value' };
  switch (field.kind) {
    case 'text': {
      const initial = isSuggested ? field.default : undefined;
      if (field.format === 'date')
        return { ...base, type: 'datepicker', ...(initial && { initial_date: initial }) };
      if (field.format === 'date-time')
        return {
          ...base,
          type: 'datetimepicker',
          ...(initial && { initial_date_time: seconds(initial) }),
        };
      if ((field.minLength ?? 0) > MAX_TEXT || (initial?.length ?? 0) > MAX_TEXT) return undefined;
      return {
        ...base,
        type: 'plain_text_input',
        ...(field.minLength && { min_length: field.minLength }),
        max_length: Math.min(field.maxLength ?? MAX_TEXT, MAX_TEXT),
        ...(initial && { initial_value: initial }),
      };
    }
    case 'number':
      return {
        ...base,
        type: 'number_input',
        is_decimal_allowed: !field.integer,
        ...(field.min != null && { min_value: String(field.min) }),
        ...(field.max != null && { max_value: String(field.max) }),
        ...(isSuggested && { initial_value: String(field.default) }),
      };
    case 'boolean': {
      const suggested = field.default == null ? undefined : choices[field.default ? 0 : 1];
      const initial = suggested ?? (field.required ? undefined : noAnswer);
      return {
        ...base,
        type: 'radio_buttons',
        options: field.required ? choices : [...choices, noAnswer],
        ...(initial && { initial_option: initial }),
      };
    }
    case 'select':
    case 'multiselect': {
      if (
        !field.options.length ||
        field.options.length > MAX_OPTIONS ||
        field.options.some(({ label }) => !label || label.length > MAX_OPTION_LABEL)
      )
        return undefined;
      const options = field.options.map(({ label }, index) => ({
        text: plain(label),
        value: String(index),
      }));
      const chosen = options.filter((_, index) => {
        const { value } = field.options[index];
        return field.kind === 'select' ? field.default === value : field.default?.includes(value);
      });
      if (field.kind === 'select')
        return {
          ...base,
          type: 'static_select',
          options,
          ...(isSuggested && { initial_option: chosen[0] }),
        };
      return {
        ...base,
        type: 'multi_static_select',
        options,
        ...(field.maxItems && { max_selected_items: field.maxItems }),
        ...(isSuggested && chosen.length > 0 && { initial_options: chosen }),
      };
    }
  }
}

/**
 * The questions of tools as a window, or nothing where Slack cannot show all of them in full.
 * `agent` is the subagent whose tools ask, left out where the heading has no room for it.
 */
export function createInputBlocks(payload: Payload, agent?: string): SlackBlocks | null {
  const blocks: SlackBlocks = [];
  for (const [i, { request }] of payload.requests.entries()) {
    const heading = `${request.server} is asking`;
    if (heading.length > MAX_HEADER) return null;
    const full = agent ? `${agent}: ${heading}` : heading;
    blocks.push({ type: 'header', text: plain(full.length > MAX_HEADER ? heading : full) });
    for (const [j, question] of request.questions.entries()) {
      /** A link is shown to its owner on the page only. */
      if (question.kind !== 'form' || question.message.length > MAX_SECTION) return null;
      if (question.message) blocks.push({ type: 'section', text: plain(question.message) });
      for (const [k, field] of question.fields.entries()) {
        const element = createControl(field);
        const label = field.label || field.name;
        const hint = describeField(field);
        if (!element || !label || label.length > MAX_LABEL || hint.length > MAX_LABEL) return null;
        blocks.push({
          type: 'input',
          block_id: blockId(i, j, k),
          label: plain(label),
          optional: !field.required,
          element,
          ...(hint && { hint: plain(hint) }),
        });
      }
    }
  }
  if (!blocks.length) return null;
  const note = `Your answers go to ${askingServers(payload)}. Never enter a password here.`;
  if (note.length > MAX_SECTION) return null;
  blocks.push({ type: 'context', elements: [plain(note)] });
  return blocks;
}

/** The value a control holds: nothing where it was left empty, `null` for a choice not offered. */
function readValue(
  field: ToolInputField,
  entry: ReviewValue = {},
): ToolInputValue | null | undefined {
  switch (field.kind) {
    case 'text': {
      if (field.format === 'date') return entry.selected_date;
      if (field.format !== 'date-time') return entry.value;
      const time = entry.selected_date_time;
      if (time == null) return undefined;
      /** The control shows minutes, so an untouched suggestion goes back as it came. */
      const isUntouched =
        field.default != null &&
        !checkToolInputField(field, field.default) &&
        Math.floor(seconds(field.default) / 60) === Math.floor(time / 60);
      return isUntouched ? field.default : new Date(time * 1000).toISOString();
    }
    case 'number': {
      const text = entry.value?.trim();
      return text ? Number(text) : undefined;
    }
    case 'boolean':
      if (!field.required && entry.selected_option?.value === noAnswer.value) return undefined;
      return entry.selected_option && ([true, false][Number(entry.selected_option.value)] ?? null);
    case 'select':
      return (
        entry.selected_option && (field.options[Number(entry.selected_option.value)]?.value ?? null)
      );
    case 'multiselect': {
      const chosen = entry.selected_options?.flatMap(
        ({ value }) => field.options[Number(value)]?.value ?? [],
      );
      return chosen?.length === entry.selected_options?.length ? chosen : null;
    }
  }
}

/** Reads a sent window: the answer to each call, or what is wrong, by the block it stands in. */
export function readInputs(
  { requests }: Payload,
  values: ReviewValues,
): { inputs: Inputs } | { errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const inputs = requests.map(({ tool_call_id, request }, i) => {
    const replies = request.questions.map((question, j): [string, ToolInputReply] => {
      if (question.kind !== 'form') throw new Error('Unsupported review');
      const content: [string, ToolInputValue][] = [];
      for (const [k, field] of question.fields.entries()) {
        const id = blockId(i, j, k);
        const value = readValue(field, values[id]?.value);
        const issue = value === null ? 'option' : checkToolInputField(field, value);
        if (issue) errors[id] = describeIssue(field, issue);
        else if (value != null && !isToolInputEmpty(value)) content.push([field.name, value]);
      }
      return [question.key, { action: 'accept', content: Object.fromEntries(content) }];
    });
    return [tool_call_id, { replies: Object.fromEntries(replies) }] as const;
  });
  return Object.keys(errors).length ? { errors } : { inputs: Object.fromEntries(inputs) };
}

/** The same no to everything that is asked. */
export function declineInputs({ requests }: Payload): Inputs {
  return Object.fromEntries(
    requests.map(({ tool_call_id, request }) => [
      tool_call_id,
      {
        replies: Object.fromEntries(
          request.questions.map(({ key }): [string, ToolInputReply] => [
            key,
            { action: 'decline' },
          ]),
        ),
      },
    ]),
  );
}
