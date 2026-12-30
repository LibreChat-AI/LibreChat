import { checkToolInputField, isToolInputEmpty } from 'librechat-data-provider';
import type {
  Agents,
  ToolInputField,
  ToolInputForm,
  ToolInputIssue,
  ToolInputReply,
  ToolInputValue,
  ToolInputAnswer,
  ToolInputQuestion,
} from 'librechat-data-provider';

/** What a field holds while it is filled in: the text of its control, a box, or several choices. */
export type FieldDraft = string | boolean | string[];

/** Reads a key that belongs to the record itself, never one inherited from `Object.prototype`. */
export const own = <T>(
  record: Readonly<Record<string, T>> | undefined,
  key: string,
): T | undefined =>
  record != null && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;

const pad = (value: number): string => String(value).padStart(2, '0');
const LOCAL_TIME = /^(\d{4})-(\d{2})-(\d{2})[Tt](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?$/;

/** The local time a `datetime-local` control shows for a stored moment. */
function toLocalTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const time = `${day}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return date.getSeconds() === 0 ? time : `${time}:${pad(date.getSeconds())}`;
}

/** Turns a `datetime-local` draft into an instant, or nothing when its day does not exist. */
function toIsoTime(draft: string): string | undefined {
  const match = LOCAL_TIME.exec(draft);
  if (!match) return undefined;
  const date = new Date(draft);
  if (
    Number.isNaN(date.getTime()) ||
    date.getFullYear() !== Number(match[1]) ||
    date.getMonth() + 1 !== Number(match[2]) ||
    date.getDate() !== Number(match[3])
  ) {
    return undefined;
  }
  return date.toISOString();
}

/** What a field starts with: the value its tool suggested, or nothing. */
export function startField(field: ToolInputField): FieldDraft {
  switch (field.kind) {
    case 'boolean':
      return field.default ?? false;
    case 'multiselect':
      return field.default ?? [];
    case 'number':
      return field.default == null ? '' : String(field.default);
    case 'text':
      return field.format === 'date-time' && field.default
        ? toLocalTime(field.default)
        : (field.default ?? '');
    default:
      return field.default ?? '';
  }
}

/** The value a field sends. Nothing where it was left empty. */
export function readField(field: ToolInputField, draft: FieldDraft): ToolInputValue | undefined {
  if (isToolInputEmpty(draft)) return undefined;
  if (typeof draft !== 'string') return draft;
  if (field.kind === 'number') {
    const trimmed = draft.trim();
    return trimmed === '' ? undefined : Number(trimmed);
  }
  if (field.kind === 'text' && field.format === 'date-time') {
    /** The control shows less than a moment can hold, so an untouched one goes back as it came. */
    const untouched = field.default != null && draft === toLocalTime(field.default);
    if (untouched && !checkToolInputField(field, field.default)) return field.default;
    if (!checkToolInputField(field, draft)) return draft;
    return toIsoTime(draft) ?? draft;
  }
  return draft;
}

type FormQuestion = Extract<ToolInputQuestion, { kind: 'form' }>;

/** Reads a filled form: its reply, or why each wrong field cannot be sent. */
export function readForm(
  { fields }: FormQuestion,
  drafts: Readonly<Record<string, FieldDraft>>,
): { reply: ToolInputReply } | { issues: Record<string, ToolInputIssue> } {
  const values: [string, ToolInputValue][] = [];
  const issues: [string, ToolInputIssue][] = [];
  for (const field of fields) {
    const value = readField(field, own(drafts, field.name) ?? startField(field));
    const issue = checkToolInputField(field, value);
    if (issue) issues.push([field.name, issue]);
    else if (value !== undefined) values.push([field.name, value]);
  }
  return issues.length > 0
    ? { issues: Object.fromEntries(issues) }
    : { reply: { action: 'accept', content: Object.fromEntries(values) } };
}

/** The answer to one call, once each of its questions has a reply. */
export function readAnswer(
  form: ToolInputForm,
  replies: Readonly<Record<string, ToolInputReply | undefined>>,
): ToolInputAnswer | undefined {
  const given: [string, ToolInputReply][] = [];
  for (const { key } of form.questions) {
    const reply = own(replies, key);
    if (!reply) return undefined;
    given.push([key, reply]);
  }
  return { replies: Object.fromEntries(given) };
}

/** Whether the reader said no to everything a tool asked. */
export function isDeclined({ answer }: Agents.ToolInputRecord): boolean {
  const replies = Object.values(answer?.replies ?? {});
  return replies.length > 0 && replies.every(({ action }) => action === 'decline');
}

/** The host of a page to open, and whether it is written in letters that can look like others. */
export function describePage(url: string): { host: string; foreign: boolean } {
  const { host, hostname } = new URL(url);
  return { host, foreign: hostname.split('.').some((label) => label.startsWith('xn--')) };
}

/** Whether the reader said earlier that they were done on this page, and the tool asks again. */
export function wasVisited(inputs: readonly Agents.ToolInputRecord[], url: string): boolean {
  return inputs.some(({ form, answer }) =>
    form.questions.some(
      (question) =>
        question.kind === 'link' &&
        question.url === url &&
        own(answer?.replies, question.key)?.action === 'accept',
    ),
  );
}
