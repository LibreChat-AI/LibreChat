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
}

const field = (
  name: string,
  type: EventFieldType,
  safety: EventFieldSafety,
  kept: EventFieldKept,
  values?: readonly string[],
): EventField => ({ name, type, safety, kept, ...(values && { values }) });

/** What every GitHub event about a pull request or its conversation names. */
const GITHUB: EventField[] = [
  field('repo', 'string', 'safe', 'repo'),
  field('number', 'number', 'safe', 'number'),
  field('actor', 'string', 'safe', 'actor'),
  field('bot', 'boolean', 'safe', 'bot'),
  field('url', 'string', 'safe', 'url'),
  field('title', 'string', 'text', 'title'),
  field('labels', 'string[]', 'text', 'labels'),
];

/** What GitHub's events about a pull request's code add: the branch it merges into, the commit. */
const CODE: EventField[] = [
  field('base', 'string', 'safe', 'branch'),
  field('sha', 'string', 'safe', 'sha'),
];

const BODY = field('body', 'string', 'text', 'text');

/** A Linear issue's events: its identifier and link, and everything people named in it. */
const LINEAR: EventField[] = [
  field('identifier', 'string', 'safe', 'item'),
  field('url', 'string', 'safe', 'url'),
  field('actor', 'string', 'text', 'actor'),
  field('state', 'string', 'text', 'state'),
  field('title', 'string', 'text', 'title'),
  field('labels', 'string[]', 'text', 'labels'),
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
  ],
  'github.pull_request_review_comment.created': [...GITHUB, ...CODE, BODY],
  'github.issue_comment.created': [...GITHUB, BODY],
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
  // A sender's own name for its event is chosen by whoever holds the source's secret, which is
  // the trust a webhook source rests on. Its body is whatever it posted.
  [WEBHOOK_EVENT_TYPE]: [field('type', 'string', 'safe', 'kind'), BODY],
  'linear.issue.create': [...LINEAR, BODY],
  'linear.issue.update': [...LINEAR, BODY],
  'linear.comment.create': [...LINEAR, BODY],
};

/** The fields one event type exposes; none for a type the catalog does not list. */
export function eventFields(type: string): readonly EventField[] {
  return (EVENT_FIELDS as Record<string, readonly EventField[] | undefined>)[type] ?? [];
}

/**
 * The fields a provider's events expose, each once, in the order the catalog lists them. Its
 * safety is the same in every event of the provider that has it.
 */
export function providerFields(provider: string): readonly EventField[] {
  const seen = new Map<string, EventField>();
  for (const type of AGENT_EVENT_TYPES) {
    if (!type.startsWith(`${provider}.`)) continue;
    for (const entry of eventFields(type)) if (!seen.has(entry.name)) seen.set(entry.name, entry);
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
