/** The value of one field a person filled in. A choice of several is a list. */
export type ToolInputValue = string | number | boolean | string[];

export interface ToolInputOption {
  value: string;
  label: string;
}

interface ToolInputFieldBase {
  name: string;
  label: string;
  description?: string;
  required?: true;
}

/** One field of a form, whatever schema the tool described it with. */
export type ToolInputField = ToolInputFieldBase &
  (
    | {
        kind: 'text';
        format?: 'email' | 'uri' | 'date' | 'date-time';
        minLength?: number;
        maxLength?: number;
        default?: string;
      }
    | { kind: 'number'; integer?: true; min?: number; max?: number; default?: number }
    | { kind: 'boolean'; default?: boolean }
    | { kind: 'select'; options: ToolInputOption[]; default?: string }
    | {
        kind: 'multiselect';
        options: ToolInputOption[];
        minItems?: number;
        maxItems?: number;
        default?: string[];
      }
  );

/** What a tool asks: fields to fill in, or a page to finish something on. */
export type ToolInputQuestion = { key: string; message: string } & (
  | { kind: 'form'; fields: ToolInputField[] }
  | { kind: 'link'; url: string }
);

/** Everything one tool call asks at once, answered at once. */
export interface ToolInputForm {
  /** Who asks: the MCP server's name. */
  server: string;
  questions: ToolInputQuestion[];
}

export interface ToolInputReply {
  action: 'accept' | 'decline';
  content?: Record<string, ToolInputValue>;
}

/** The replies to one call's questions, by the key of each question. */
export interface ToolInputAnswer {
  replies: Record<string, ToolInputReply>;
}

/** Why a field cannot be sent. The interface turns it into a sentence. */
export type ToolInputIssue =
  | 'required'
  | 'length'
  | 'email'
  | 'uri'
  | 'date'
  | 'number'
  | 'integer'
  | 'range'
  | 'option'
  | 'count';

/** The longest text a person may enter where the tool sets no limit. */
export const TOOL_INPUT_MAX_TEXT = 16_000;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME =
  /^\d{4}-\d{2}-\d{2}[Tt](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

const isDay = (value: string): boolean => {
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
};

function checkFormat(
  format: Extract<ToolInputField, { kind: 'text' }>['format'],
  value: string,
): ToolInputIssue | undefined {
  switch (format) {
    case 'email':
      return EMAIL.test(value) ? undefined : 'email';
    case 'uri':
      return URL.canParse(value) ? undefined : 'uri';
    case 'date':
      return DATE.test(value) && isDay(value) ? undefined : 'date';
    case 'date-time':
      return DATE_TIME.test(value) && isDay(value.slice(0, 10)) ? undefined : 'date';
    default:
      return undefined;
  }
}

const isOutside = (value: number, min = -Infinity, max = Infinity): boolean =>
  value < min || value > max;

/** Whether a field was left empty. An unchecked box is an answer. */
export function isToolInputEmpty(value: unknown): boolean {
  return value == null || value === '' || (Array.isArray(value) && value.length === 0);
}

/** What is wrong with the value of one field, or nothing. */
export function checkToolInputField(
  field: ToolInputField,
  value: unknown,
): ToolInputIssue | undefined {
  if (isToolInputEmpty(value)) return field.required ? 'required' : undefined;
  switch (field.kind) {
    case 'text':
      if (typeof value !== 'string') return 'length';
      if (isOutside(value.length, field.minLength, field.maxLength ?? TOOL_INPUT_MAX_TEXT)) {
        return 'length';
      }
      return checkFormat(field.format, value);
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) return 'number';
      if (field.integer && !Number.isInteger(value)) return 'integer';
      return isOutside(value, field.min, field.max) ? 'range' : undefined;
    case 'boolean':
      return typeof value === 'boolean' ? undefined : 'option';
    case 'select':
      return field.options.some((option) => option.value === value) ? undefined : 'option';
    case 'multiselect': {
      if (!Array.isArray(value) || new Set(value).size !== value.length) return 'option';
      const known = new Set<unknown>(field.options.map((option) => option.value));
      if (value.some((item) => !known.has(item))) return 'option';
      return isOutside(value.length, field.minItems, field.maxItems) ? 'count' : undefined;
    }
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value != null && typeof value === 'object' && !Array.isArray(value);

const own = (record: Record<string, unknown>, key: string): unknown =>
  Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;

function readReply(question: ToolInputQuestion, reply: unknown): ToolInputReply | undefined {
  if (!isRecord(reply)) return undefined;
  if (reply.action === 'decline') return { action: 'decline' };
  if (reply.action !== 'accept') return undefined;
  if (question.kind === 'link') return { action: 'accept' };
  const content = reply.content ?? {};
  if (!isRecord(content)) return undefined;
  const names = new Set(question.fields.map((field) => field.name));
  if (Object.keys(content).some((name) => !names.has(name))) return undefined;
  const values: [string, ToolInputValue][] = [];
  for (const field of question.fields) {
    const value = own(content, field.name);
    if (checkToolInputField(field, value) != null) return undefined;
    if (!isToolInputEmpty(value)) values.push([field.name, value as ToolInputValue]);
  }
  return { action: 'accept', content: Object.fromEntries(values) };
}

/**
 * Reads the answer to one call from outside. It is returned only if it has a valid reply to each
 * question and nothing else; fields that were left empty are taken out.
 */
export function readToolInputAnswer(
  form: ToolInputForm,
  answer: unknown,
): ToolInputAnswer | undefined {
  const given = isRecord(answer) ? answer.replies : undefined;
  if (!isRecord(given) || Object.keys(given).length !== form.questions.length) return undefined;
  const replies: [string, ToolInputReply][] = [];
  for (const question of form.questions) {
    const reply = readReply(question, own(given, question.key));
    if (!reply) return undefined;
    replies.push([question.key, reply]);
  }
  return { replies: Object.fromEntries(replies) };
}
