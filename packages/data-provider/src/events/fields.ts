import { z } from 'zod';
import type { Subscription } from '../types/subscriptions';
import type { AgentEventType } from '../types/eventTypes';
import { AGENT_EVENT_TYPES, WEBHOOK_EVENT_TYPE } from '../types/eventTypes';

/**
 * The fields an agent event exposes to a subscription's steps, by name: what conditions test
 * and what placeholders in its instructions name. One catalog, shared by the server and the
 * editor, so both offer and accept the same names.
 *
 * Each field has a type and a safety class:
 * - `safe`: a value people outside the deployment cannot write freely, such as an id, a number,
 *   a state from a fixed list, a repository, branch or account login, or a link the provider
 *   built. It may be placed into instructions.
 * - `text`: free text people write, such as a title, a body, a label or a display name. It is
 *   never placed into instructions, since its author would then be writing them; the agent
 *   reads it in the fenced event data instead.
 *
 * `kept` names where the turn's record of the event holds the field's value (`TTriggerDetail`,
 * or `TTriggerNotice` for `kind`), so a placeholder can be filled in from it. A field only a
 * condition can test, read from the delivery as it arrives, leaves it out.
 *
 * A field's name has one type, and one set of values, in every event that has it; its safety
 * and where it is kept may differ by provider.
 */
export const EVENT_FIELD_TYPES = [
  'string',
  'number',
  'boolean',
  'enum',
  'string[]',
  'time',
] as const;
export type EventFieldType = (typeof EVENT_FIELD_TYPES)[number];

export type EventFieldSafety = 'safe' | 'text';

/** Where a turn's record of an event keeps a field: a key of its detail, or a notice's `kind`. */
export type EventFieldKept =
  | 'repo'
  | 'number'
  | 'item'
  | 'actor'
  | 'bot'
  | 'url'
  | 'title'
  | 'state'
  | 'text'
  | 'sha'
  | 'branch'
  | 'labels'
  | 'kind';

export interface EventField {
  /** A stored value: conditions and placeholders name it, so it is never renamed. */
  name: string;
  type: EventFieldType;
  safety: EventFieldSafety;
  /** The values an `enum` field takes. */
  values?: readonly string[];
  kept?: EventFieldKept;
  /** Whether a condition compares it without case, as its provider compares it. */
  fold?: boolean;
}

const field = (
  name: string,
  type: EventFieldType,
  safety: EventFieldSafety,
  kept: EventFieldKept,
  values?: readonly string[],
): EventField => ({ name, type, safety, kept, ...(values && { values }) });

/** A field compared without case, as its provider compares it: a repository, a login, a label. */
const folded = (entry: EventField): EventField => ({ ...entry, fold: true });

/** A field only a condition tests: the turn's record of the event does not keep it. */
const tested = (
  name: string,
  type: EventFieldType,
  safety: EventFieldSafety,
  values?: readonly string[],
): EventField => ({ name, type, safety, ...(values && { values }) });

export const ASSOCIATIONS = [
  'owner',
  'member',
  'collaborator',
  'contributor',
  'first_time_contributor',
  'first_timer',
  'mannequin',
  'none',
] as const;

/** The author's relation to the repository, as GitHub reports it on reviews and comments. */
const ASSOCIATION = tested('actor.association', 'enum', 'safe', ASSOCIATIONS);

/** What every GitHub event about a pull request, an issue, or its conversation names. */
const GITHUB: EventField[] = [
  folded(field('repo', 'string', 'safe', 'repo')),
  field('number', 'number', 'safe', 'number'),
  folded(field('actor', 'string', 'safe', 'actor')),
  field('bot', 'boolean', 'safe', 'bot'),
  field('url', 'string', 'safe', 'url'),
  field('title', 'string', 'text', 'title'),
  folded(field('labels', 'string[]', 'text', 'labels')),
];

/** What GitHub's events about a pull request's code add: the branch it merges into, the commit. */
const CODE: EventField[] = [
  field('base', 'string', 'safe', 'branch'),
  field('sha', 'string', 'safe', 'sha'),
];

const BODY = field('body', 'string', 'text', 'text');

/** A Linear issue's events: its identifier and link, and everything people named in it. */
const LINEAR: EventField[] = [
  folded(field('identifier', 'string', 'safe', 'item')),
  field('url', 'string', 'safe', 'url'),
  folded(field('actor', 'string', 'text', 'actor')),
  field('state', 'string', 'text', 'state'),
  field('title', 'string', 'text', 'title'),
  folded(field('labels', 'string[]', 'text', 'labels')),
  // The team an issue is filed under, by its key, or its id where it has none.
  folded(tested('team', 'string', 'text')),
];

export const REVIEW_STATES = ['approved', 'changes_requested', 'commented', 'dismissed'] as const;
export const CHECK_CONCLUSIONS = [
  'success',
  'failure',
  'neutral',
  'cancelled',
  'skipped',
  'timed_out',
  'action_required',
  'stale',
  'startup_failure',
] as const;
/** How a pull request was closed. */
export const CLOSE_OUTCOMES = ['merged', 'closed'] as const;

export const EVENT_FIELDS: Readonly<Record<AgentEventType, readonly EventField[]>> = {
  'github.pull_request_review.submitted': [
    ...GITHUB,
    ...CODE,
    field('review.state', 'enum', 'safe', 'state', REVIEW_STATES),
    BODY,
    ASSOCIATION,
  ],
  'github.pull_request_review_comment.created': [...GITHUB, ...CODE, BODY, ASSOCIATION],
  'github.issue_comment.created': [...GITHUB, BODY, ASSOCIATION],
  'github.check_suite.completed': [
    ...GITHUB,
    ...CODE,
    field('check.conclusion', 'enum', 'safe', 'state', CHECK_CONCLUSIONS),
  ],
  'github.pull_request.closed': [
    ...GITHUB,
    field('base', 'string', 'safe', 'branch'),
    field('outcome', 'enum', 'safe', 'state', CLOSE_OUTCOMES),
  ],
  // An issue is opened or reopened: its author's own words are its body.
  'github.issues.opened': [...GITHUB, BODY, ASSOCIATION],
  'github.issues.reopened': [...GITHUB, BODY, ASSOCIATION],
  'github.issues.commented': [...GITHUB, BODY, ASSOCIATION],
  // A sender's own name for its event is chosen by whoever holds the source's secret, which is
  // the trust a webhook source rests on. Its body is whatever it posted.
  [WEBHOOK_EVENT_TYPE]: [
    field('type', 'string', 'safe', 'kind'),
    BODY,
    tested('bytes', 'number', 'safe'),
  ],
  'linear.issue.create': [...LINEAR, BODY],
  'linear.issue.update': [...LINEAR, BODY],
  'linear.comment.create': [...LINEAR, BODY],
  'linear.agent_session.created': [...LINEAR, BODY],
  'linear.agent_session.prompted': [...LINEAR, BODY],
};

/** The fields one event type exposes; none for a type the catalog does not list. */
export function eventFields(type: string): readonly EventField[] {
  return (EVENT_FIELDS as Record<string, readonly EventField[] | undefined>)[type] ?? [];
}

/**
 * The fields a provider's events expose to placeholders, each once, in the order the catalog
 * lists them: those the turn keeps. A field only a condition tests is not among them, so a
 * placeholder naming one is left as written, like any name the catalog does not know. Its
 * safety is the same in every event of the provider that has it.
 */
export function providerFields(provider: string): readonly EventField[] {
  const seen = new Map<string, EventField>();
  for (const type of AGENT_EVENT_TYPES) {
    if (!type.startsWith(`${provider}.`)) continue;
    for (const entry of eventFields(type))
      if (entry.kept && !seen.has(entry.name)) seen.set(entry.name, entry);
  }
  return [...seen.values()];
}

/** Most placeholders one subscription's instructions are filled in at. */
export const PLACEHOLDERS_MAX = 100;
/**
 * Longest value one placeholder is filled in with; a longer one is cut. It is the longest link
 * a turn keeps, so no single value is cut: only the list a gathered turn joins can reach it.
 */
export const PLACEHOLDER_VALUE_MAX = 2048;

/**
 * A placeholder as instructions write one: a field's name between double braces, spaces
 * allowed inside them, as in `{{repo}}` or `{{ review.state }}`.
 */
export const PLACEHOLDER = /\{\{\s*([a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*)\s*\}\}/g;

/** The field names instructions place, each once, in the order they first appear. */
export function placeholders(prompt: string): string[] {
  const names = new Set<string>();
  for (const match of prompt.matchAll(PLACEHOLDER)) names.add(match[1]);
  return [...names];
}

/** Whether the saved subscription can run without a provider event. */
export function canRunSubscriptionManually(
  subscription: Pick<
    Subscription,
    'enabled' | 'target' | 'group' | 'watch' | 'window' | 'when' | 'filters' | 'after' | 'prompt'
  >,
): boolean {
  return (
    subscription.enabled &&
    subscription.target === 'new' &&
    (subscription.group?.by ?? 'event') === 'event' &&
    subscription.group?.only !== true &&
    !subscription.watch &&
    subscription.window == null &&
    subscription.when == null &&
    Object.keys(subscription.filters ?? {}).length === 0 &&
    !subscription.after?.length &&
    placeholders(subscription.prompt).length === 0
  );
}

/**
 * The fields instructions may place, for the events a subscription chose: safe fields the
 * turn keeps, each once. A field one of the events lacks is still offered: on that event it is
 * filled in with nothing.
 */
export function placeable(types: readonly string[]): EventField[] {
  const seen = new Map<string, EventField>();
  for (const type of types)
    for (const entry of eventFields(type))
      if (entry.safety === 'safe' && entry.kept && !seen.has(entry.name))
        seen.set(entry.name, entry);
  return [...seen.values()];
}

/**
 * The text fields instructions on a provider's subscription place, which saving refuses:
 * filling one in would let whoever wrote that text write the agent's instructions. A name the
 * catalog does not know is not among them; it is left as written.
 */
export function refusedPlaceholders(prompt: string, provider: string): string[] {
  const text = new Set(
    providerFields(provider)
      .filter((entry) => entry.safety === 'text')
      .map((entry) => entry.name),
  );
  return placeholders(prompt).filter((name) => text.has(name));
}

/** Every field by name, as the first event type that has it defines it. */
const NAMED: ReadonlyMap<string, EventField> = new Map(
  AGENT_EVENT_TYPES.flatMap((type) =>
    eventFields(type).map((entry) => [entry.name, entry] as const),
  ).reverse(),
);

/** A field's definition by name, or `undefined` for a name the catalog does not know. */
export function fieldNamed(name: string): EventField | undefined {
  return NAMED.get(name);
}

/** Whether the catalog knows a field by that name. */
export function isEventFieldName(value: unknown): value is string {
  return typeof value === 'string' && NAMED.has(value);
}

/**
 * The fields any of the event types has, each once, in the order the catalog lists them: the
 * fields a condition on a subscription to those events may test.
 */
export function testable(types: readonly string[]): EventField[] {
  const seen = new Map<string, EventField>();
  for (const type of types)
    for (const entry of eventFields(type)) if (!seen.has(entry.name)) seen.set(entry.name, entry);
  return [...seen.values()];
}

/** One event's values, by field name. A field the event does not fill is absent. */
export type EventFieldValues = Record<string, string | number | boolean | string[]>;

/**
 * How a condition compares a field with its value:
 * - `is`, `is_not`: equal, or not.
 * - `in`, `not_in`: equal to one of a list, or to none of it.
 * - `contains`, `not_contains`: for text, holds the value anywhere, ignoring case; for a list,
 *   has an entry equal to it.
 * - `like`: matches a pattern where `*` stands for any run of characters; for a list, any entry
 *   does. No other character is special.
 * - `gt`, `lt`: a number greater or less than the value.
 * - `exists`, `missing`: the event fills the field, or does not. An empty list is missing.
 */
export const conditionOps = [
  'is',
  'is_not',
  'in',
  'not_in',
  'contains',
  'not_contains',
  'like',
  'gt',
  'lt',
  'exists',
  'missing',
] as const;
export type ConditionOp = (typeof conditionOps)[number];

/** The comparisons each type of field allows, in the order an editor offers them. */
export const CONDITION_OPS: Readonly<Record<EventFieldType, readonly ConditionOp[]>> = {
  string: ['is', 'is_not', 'in', 'not_in', 'contains', 'not_contains', 'like', 'exists', 'missing'],
  enum: ['is', 'is_not', 'in', 'not_in', 'exists', 'missing'],
  number: ['is', 'is_not', 'gt', 'lt', 'exists', 'missing'],
  boolean: ['is', 'exists', 'missing'],
  'string[]': ['contains', 'not_contains', 'like', 'exists', 'missing'],
  time: ['exists', 'missing'],
};

/** What value an op takes: none, one, or a list. */
export type ConditionArity = 'none' | 'one' | 'many';
export function arityOf(op: ConditionOp): ConditionArity {
  if (op === 'exists' || op === 'missing') return 'none';
  return op === 'in' || op === 'not_in' ? 'many' : 'one';
}

/** The most conditions a subscription may hold, whatever a deployment sets. */
export const SUBSCRIPTION_RULES_MAX = 50;
/** The most conditions a subscription may hold when a deployment sets no limit. */
export const SUBSCRIPTION_RULES_DEFAULT = 20;
export const SUBSCRIPTION_RULE_VALUE_MAX_LENGTH = 256;
export const SUBSCRIPTION_RULE_VALUES_MAX = 50;

const ruleText = z.string().trim().min(1).max(SUBSCRIPTION_RULE_VALUE_MAX_LENGTH);

const ruleShape = z
  .object({
    field: z.string().refine(isEventFieldName, { message: 'unknown field' }),
    op: z.enum(conditionOps),
    value: z
      .union([
        ruleText,
        z.number().finite(),
        z.boolean(),
        z.array(ruleText).min(1).max(SUBSCRIPTION_RULE_VALUES_MAX),
      ])
      .optional(),
  })
  .strict();
export type SubscriptionRule = z.infer<typeof ruleShape>;

/** One condition: a field, how it is compared, and the value it is compared with. */
export const subscriptionRuleSchema = ruleShape.refine(ruleFits, {
  message: 'invalid rule',
  path: ['value'],
});

/**
 * The conditions an event has to meet to start a run, after the subscription's filters. `all`
 * needs every rule to hold, `any` at least one.
 */
export const subscriptionWhenSchema = z
  .object({
    match: z.enum(['all', 'any']),
    rules: z.array(subscriptionRuleSchema).min(1).max(SUBSCRIPTION_RULES_MAX),
  })
  .strict();
export type SubscriptionWhen = z.infer<typeof subscriptionWhenSchema>;

/** Whether a rule's op suits its field, and its value suits both. */
export function ruleFits(rule: SubscriptionRule): boolean {
  const field = fieldNamed(rule.field);
  if (field == null || !CONDITION_OPS[field.type].includes(rule.op)) return false;
  const { value } = rule;
  const arity = arityOf(rule.op);
  if (arity === 'none') return value === undefined;
  if (arity === 'many') return Array.isArray(value);
  if (rule.op === 'gt' || rule.op === 'lt') return typeof value === 'number';
  switch (field.type) {
    case 'number':
      return typeof value === 'number';
    case 'boolean':
      return typeof value === 'boolean';
    default:
      return typeof value === 'string';
  }
}

/**
 * Whether a subscription's conditions fit the events it listens for: at most `limit` rules,
 * each on a field at least one of the events has. A rule on a field one event type does not
 * have is not applied to that type's events.
 */
export function whenFits(
  when: SubscriptionWhen,
  events: readonly string[],
  limit: number = SUBSCRIPTION_RULES_DEFAULT,
): boolean {
  if (when.rules.length > Math.min(limit, SUBSCRIPTION_RULES_MAX)) return false;
  const names = new Set(testable(events).map((entry) => entry.name));
  return when.rules.every((rule) => names.has(rule.field) && ruleFits(rule));
}

/**
 * Whether `value` matches a pattern where `*` stands for any run of characters. Matched piece
 * by piece, never through a regular expression, so no pattern can make it slow.
 */
export function globMatches(pattern: string, value: string): boolean {
  const pieces = pattern.split('*');
  if (pieces.length === 1) return pattern === value;
  const first = pieces[0];
  const last = pieces[pieces.length - 1];
  if (!value.startsWith(first)) return false;
  let at = first.length;
  for (let i = 1; i < pieces.length - 1; i++) {
    const found = value.indexOf(pieces[i], at);
    if (found < 0) return false;
    at = found + pieces[i].length;
  }
  return value.length - last.length >= at && value.endsWith(last);
}

const lower = (value: string) => value.toLowerCase();

/** Whether one rule holds for a field's value; `undefined` is a field the event does not fill. */
export function ruleHolds(
  rule: SubscriptionRule,
  value: string | number | boolean | string[] | undefined,
): boolean {
  const present = Array.isArray(value) ? value.length > 0 : value !== undefined;
  if (rule.op === 'missing') return !present;
  if (!present || value === undefined) return false;
  if (rule.op === 'exists') return true;
  const fold = (text: string) => (fieldNamed(rule.field)?.fold === true ? lower(text) : text);
  const target = rule.value;
  if (Array.isArray(value)) {
    if (typeof target !== 'string') return false;
    if (rule.op === 'like') return value.some((entry) => globMatches(fold(target), fold(entry)));
    const has = value.some((entry) => fold(entry) === fold(target));
    if (rule.op === 'contains') return has;
    if (rule.op === 'not_contains') return !has;
    return false;
  }
  if (typeof value === 'number') {
    if (typeof target !== 'number') return false;
    if (rule.op === 'gt') return value > target;
    if (rule.op === 'lt') return value < target;
    if (rule.op === 'is') return value === target;
    if (rule.op === 'is_not') return value !== target;
    return false;
  }
  if (typeof value === 'boolean') {
    return rule.op === 'is' && value === target;
  }
  switch (rule.op) {
    case 'is':
      return typeof target === 'string' && fold(value) === fold(target);
    case 'is_not':
      return typeof target === 'string' && fold(value) !== fold(target);
    case 'in':
      return Array.isArray(target) && target.some((entry) => fold(entry) === fold(value));
    case 'not_in':
      return Array.isArray(target) && !target.some((entry) => fold(entry) === fold(value));
    case 'contains':
      return typeof target === 'string' && lower(value).includes(lower(target));
    case 'not_contains':
      return typeof target === 'string' && !lower(value).includes(lower(target));
    case 'like':
      return typeof target === 'string' && globMatches(fold(target), fold(value));
    default:
      return false;
  }
}

/**
 * The index of the rule an event fails, or `null` when it meets the conditions. Only the
 * rules on fields its type has are applied; with none of them left, it meets them. With `any`,
 * the index is the first applied rule's, since none held.
 */
export function failedRule(
  when: SubscriptionWhen | undefined,
  type: string,
  values: EventFieldValues,
): number | null {
  if (when == null) return null;
  const names = new Set(eventFields(type).map((entry) => entry.name));
  const applied = when.rules
    .map((rule, index) => ({ rule, index }))
    .filter(({ rule }) => names.has(rule.field));
  if (applied.length === 0) return null;
  if (when.match === 'any') {
    return applied.some(({ rule }) => ruleHolds(rule, values[rule.field]))
      ? null
      : applied[0].index;
  }
  const failed = applied.find(({ rule }) => !ruleHolds(rule, values[rule.field]));
  return failed == null ? null : failed.index;
}
