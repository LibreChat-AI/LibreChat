import { createHash } from 'node:crypto';
import type { AgentEventType } from 'librechat-data-provider';
import type { Occurrence as Routed, Outcome as Read, Entry, Limits } from '../occurrence';
import type { Redaction } from '../text';
import type { Item } from './item';
import { excerpt, line, link } from '../text';
import { LIMITS } from '../occurrence';
import { isUuid } from './item';

/** Longest issue title kept; Linear's own limit is under it. */
const TITLE = 256;
/** Longest person, team, state or label name kept. */
const NAME = 100;
/** Most labels kept, in the order Linear lists them. */
const LABELS = 100;
/** Most changed-field names kept from an update. */
const CHANGES = 32;
/** Linear serves every workspace's pages from this one host. */
const HOST = 'linear.app';

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const WORD = /^[a-z_]{1,32}$/i;
const FIELD = /^[A-Za-z]{1,40}$/;
/** `ENG-123`: a team key, a dash and the issue's number. */
const IDENTIFIER = /^[A-Za-z0-9]{1,16}-[1-9]\d{0,9}$/;
const TEAM_KEY = /^[A-Za-z0-9]{1,16}$/;
/**
 * Linear's own credential shapes (`lin_api_…`, `lin_oauth_…`, `lin_wh_…`), handed to the shared
 * cleaning, which removes these together with the shapes every provider's text is checked for.
 */
export const SHAPES: readonly Redaction[] = [[/\blin_[a-z]{2,10}_[A-Za-z0-9]{16,}/g, '[redacted]']];

/** The stored ids of the Linear events an agent can be subscribed to. */
export const LINEAR_EVENT_TYPES = [
  'linear.issue.create',
  'linear.issue.update',
  'linear.comment.create',
  'linear.agent_session.created',
  'linear.agent_session.prompted',
] as const;

export type EventType = (typeof LINEAR_EVENT_TYPES)[number];

/**
 * The fixed list of Linear events, by stored id. An id is Linear's own type and action in
 * lower case; only the agent session's type is respelled, from `AgentSessionEvent`.
 */
export const catalog: Readonly<Record<EventType, Entry>> = {
  'linear.issue.create': { provider: 'linear', event: 'Issue', action: 'create' },
  'linear.issue.update': { provider: 'linear', event: 'Issue', action: 'update' },
  'linear.comment.create': { provider: 'linear', event: 'Comment', action: 'create' },
  'linear.agent_session.created': {
    provider: 'linear',
    event: 'AgentSessionEvent',
    action: 'created',
  },
  'linear.agent_session.prompted': {
    provider: 'linear',
    event: 'AgentSessionEvent',
    action: 'prompted',
  },
};

/**
 * Who caused an event, as the payload describes them.
 * - `user`: an account in the workspace. The payload does not say whether it is a full member,
 *   a guest, or another app's user, so that question is asked of Linear, not answered here.
 * - `app`: an OAuth application acting as itself.
 * - `integration`: one of Linear's integrations.
 * - `external`: someone outside the workspace, such as a customer writing through a synced thread.
 * - `other`: a kind of actor this reader does not know.
 * - `none`: Linear named nobody: the actor has been deleted, or an automation started a session.
 */
export interface Actor {
  kind: 'user' | 'app' | 'integration' | 'external' | 'other' | 'none';
  /** Linear's id of the actor, in lower case, when the payload gives one that reads as an id. */
  id?: string;
  name?: string;
  /** True for everything that is not a workspace user, and for anything Linear marks as a bot's. */
  bot: boolean;
}

export interface Team {
  id: string;
  /** The team's key, the prefix of its issues' identifiers. Display text and filter input. */
  key?: string;
  name?: string;
}

/**
 * One thing that happened to one issue or session, reduced to what routing and the turn's
 * first message need. Every field is copied by name from the payload, so nothing else in a
 * delivery can reach a queue, a log or a prompt through it. Identity fields are required and
 * exact; display fields are optional, bounded, and dropped when they do not read cleanly.
 */
export interface Occurrence {
  type: EventType;
  item: Item;
  /**
   * The event's identity, SHA-256 in hex over signed fields that say which event this is: the
   * workspace, the type, the entity's id and, for an update, the entity's time of change. It
   * leaves out `webhookTimestamp`, which names when a delivery was sent, so Linear sending the
   * same event again has the same key whether or not the retried body is byte-identical. No
   * header takes part: Linear signs the body only.
   */
  key: string;
  /** Linear's organization id: the workspace, and the install a connection is bound to. */
  workspace: string;
  actor: Actor;
  /** Unix time in milliseconds, from the payload. */
  occurredAt: number;
  /** The issue the event belongs to, when the item is not that issue itself. */
  issue?: string;
  /** The issue's identifier, such as `ENG-123`. Display text; never an identity. */
  identifier?: string;
  /** The issue's title, at most 256 characters, on one line. */
  title?: string;
  team?: Team;
  /** The issue's label names, when the payload lists them. An empty list means it lists none. */
  labels?: string[];
  /** The issue's workflow state by name, exactly as the workspace spells it. */
  state?: string;
  /** The kind of workflow state: `triage`, `backlog`, `unstarted`, `started`, `completed`, `canceled`. */
  phase?: string;
  /** The page of the issue, the comment or the session, on Linear's own host. */
  url?: string;
  /**
   * The issue's description, the comment, or what was asked of the agent, at most
   * the configured text limit with credentials removed. Written outside the deployment.
   */
  text?: string;
  /** For an update: the names of the fields that changed, sorted. */
  changed?: string[];
  /** The app user an issue is delegated to, when it is. */
  delegate?: string;
  /** The user a comment was written as. */
  author?: string;
  /** For a session: the app user it belongs to, which is the receiving app's own. */
  app?: string;
  /** True when a person asked the agent to stop. No further action may follow it. */
  stop?: boolean;
}

/**
 * Why a delivery produced no event. `event` and `action` mean the catalog does not list it;
 * `item` means it is listed but is not about something an agent can follow, such as a comment
 * on a document. All three are expected, and the delivery is acknowledged and dropped.
 */
export type Ignored = 'event' | 'action' | 'item';

export type Outcome =
  | { ok: true; value: Occurrence[] }
  | { ok: false; error: { code: 'ignored'; reason: Ignored } }
  /** A listed event whose payload could not be read; `field` is the first path that failed. */
  | { ok: false; error: { code: 'malformed'; field: string } };

type Body = Record<string, unknown>;
type Reader = (body: Body, limits: Limits) => Occurrence | null;

/** Raised and caught inside this module; it carries a field path and never payload text. */
class Malformed extends Error {
  constructor(readonly field: string) {
    super('malformed');
  }
}

function isRecord(value: unknown): value is Body {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function record(parent: Body, key: string, path: string): Body {
  const value = parent[key];
  if (!isRecord(value)) {
    throw new Malformed(path);
  }
  return value;
}

function uuid(parent: Body, key: string, path: string): string {
  const value = parent[key];
  if (!isUuid(value)) {
    throw new Malformed(path);
  }
  return value.toLowerCase();
}

/** An id that may be absent; one that is present and does not read is a fault, not an absence. */
function maybe(parent: Body, key: string, path: string): string | undefined {
  return parent[key] == null ? undefined : uuid(parent, key, path);
}

function time(parent: Body, key: string, path: string): number {
  const value = parent[key];
  const at = typeof value === 'string' && TIMESTAMP.test(value) ? Date.parse(value) : NaN;
  if (!Number.isSafeInteger(at) || at < 0) {
    throw new Malformed(path);
  }
  return at;
}

function word(value: unknown): string | undefined {
  return typeof value === 'string' && WORD.test(value) ? value.toLowerCase() : undefined;
}

/**
 * A name a filter compares exactly, such as a label or a state: kept only as it stands, never
 * cut or cleaned, since a changed copy could match a filter the real name does not.
 */
function exact(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.length <= max && line(value, max) === value
    ? value
    : undefined;
}

/** Outsider text, cut to the deployment's bound with Linear's and the common credentials removed. */
function text(value: unknown, limits: Limits): string | undefined {
  return excerpt(value, limits.excerpt, SHAPES);
}

/** A page on Linear's own host over HTTPS; anything else in a payload's link field is dropped. */
function page(value: unknown): string | undefined {
  const url = link(value);
  if (url == null) {
    return undefined;
  }
  const { protocol, host } = new URL(url);
  return protocol === 'https:' && host === HOST ? url : undefined;
}

function kind(value: unknown): Actor['kind'] {
  const type = typeof value === 'string' ? value.toLowerCase().replace(/[^a-z]/g, '') : '';
  if (type === 'user') {
    return 'user';
  }
  if (type.includes('oauth') || type === 'app') {
    return 'app';
  }
  if (type.includes('integration')) {
    return 'integration';
  }
  if (type.includes('external')) {
    return 'external';
  }
  return 'other';
}

/** The actor a data change names. Linear sends `null` for one that has since been deleted. */
function actor(value: unknown, marked: boolean): Actor {
  if (!isRecord(value)) {
    return { kind: 'none', bot: true };
  }
  const which = kind(value.type);
  const name = line(value.name, NAME);
  return {
    kind: which,
    ...(isUuid(value.id) && { id: value.id.toLowerCase() }),
    ...(name != null && { name }),
    bot: which !== 'user' || marked,
  };
}

/**
 * A person a session or a prompt names. These fields hold a workspace user by their schema, so
 * there is no type to read; an absent one means no person is responsible, as when an
 * automation delegates an issue.
 */
function person(value: unknown): Actor {
  if (!isRecord(value) || !isUuid(value.id)) {
    return { kind: 'none', bot: true };
  }
  const name = line(value.name, NAME);
  return { kind: 'user', id: value.id.toLowerCase(), ...(name != null && { name }), bot: false };
}

function team(value: unknown, fallback: unknown): Team | undefined {
  if (isRecord(value) && isUuid(value.id)) {
    const key = typeof value.key === 'string' && TEAM_KEY.test(value.key) ? value.key : undefined;
    const name = exact(value.name, NAME);
    return {
      id: value.id.toLowerCase(),
      ...(key != null && { key }),
      ...(name != null && { name }),
    };
  }
  return isUuid(fallback) ? { id: fallback.toLowerCase() } : undefined;
}

function labels(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const names = new Set<string>();
  for (const label of value) {
    if (names.size >= LABELS) {
      break;
    }
    const name = isRecord(label) ? exact(label.name, NAME) : undefined;
    if (name != null) {
      names.add(name);
    }
  }
  return Array.from(names);
}

/** The names of the fields an update changed. Only names: the old values are not copied. */
function changed(value: unknown): string[] | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  return Object.keys(value)
    .filter((key) => FIELD.test(key))
    .sort()
    .slice(0, CHANGES);
}

/** What an issue's own fields say about it, wherever in a payload the issue appears. */
function described(
  issue: Body,
): Pick<Occurrence, 'identifier' | 'title' | 'team' | 'labels' | 'state' | 'phase'> {
  const identifier =
    typeof issue.identifier === 'string' && IDENTIFIER.test(issue.identifier)
      ? issue.identifier
      : undefined;
  const title = line(issue.title, TITLE, SHAPES);
  const where = team(issue.team, issue.teamId);
  const listed = labels(issue.labels);
  const status = isRecord(issue.state) ? issue.state : undefined;
  const state = exact(status?.name, NAME);
  const phase = word(status?.type);
  return {
    ...(identifier != null && { identifier }),
    ...(title != null && { title }),
    ...(where != null && { team: where }),
    ...(listed != null && { labels: listed }),
    ...(state != null && { state }),
    ...(phase != null && { phase }),
  };
}

function identity(workspace: string, type: EventType, id: string, stamp = ''): string {
  return createHash('sha256')
    .update(['linear', workspace, type, id, stamp].join('\n'))
    .digest('hex');
}

function issue(type: 'linear.issue.create' | 'linear.issue.update'): Reader {
  return (body, limits) => {
    const data = record(body, 'data', 'data');
    const workspace = uuid(body, 'organizationId', 'organizationId');
    const id = uuid(data, 'id', 'data.id');
    const created = type === 'linear.issue.create';
    const field = created ? 'createdAt' : 'updatedAt';
    const occurredAt = time(data, field, `data.${field}`);
    const url = page(data.url) ?? page(body.url);
    const description = created ? text(data.description, limits) : undefined;
    const fields = created ? undefined : changed(body.updatedFrom);
    const delegate = maybe(data, 'delegateId', 'data.delegateId');
    return {
      type,
      item: { provider: 'linear', kind: 'issue', id },
      /** An issue is created once; each update is told from the last by the issue's own time. */
      key: identity(workspace, type, id, created ? '' : String(occurredAt)),
      workspace,
      actor: actor(body.actor, data.botActor != null),
      occurredAt,
      ...described(data),
      ...(url != null && { url }),
      ...(description != null && { text: description }),
      ...(fields != null && { changed: fields }),
      ...(delegate != null && { delegate }),
    };
  };
}

/** Linear sends comments on documents, project updates and initiatives too; only an issue's count. */
function comment(body: Body, limits: Limits): Occurrence | null {
  const data = record(body, 'data', 'data');
  if (data.issueId == null) {
    return null;
  }
  const workspace = uuid(body, 'organizationId', 'organizationId');
  const id = uuid(data, 'id', 'data.id');
  const on = uuid(data, 'issueId', 'data.issueId');
  const url = page(body.url);
  const said = text(data.body, limits);
  const author = maybe(data, 'userId', 'data.userId');
  return {
    type: 'linear.comment.create',
    item: { provider: 'linear', kind: 'issue', id: on },
    key: identity(workspace, 'linear.comment.create', id),
    workspace,
    actor: actor(body.actor, data.botActor != null),
    occurredAt: time(data, 'createdAt', 'data.createdAt'),
    ...(isRecord(data.issue) ? described(data.issue) : {}),
    ...(url != null && { url }),
    ...(said != null && { text: said }),
    ...(author != null && { author }),
  };
}

/** The fields both session events share: the session, its issue and the app it belongs to. */
function session(body: Body): {
  workspace: string;
  id: string;
  about: Body;
  rest: Partial<Occurrence>;
} {
  const about = record(body, 'agentSession', 'agentSession');
  const workspace = uuid(body, 'organizationId', 'organizationId');
  const id = uuid(about, 'id', 'agentSession.id');
  const app = uuid(body, 'appUserId', 'appUserId');
  const on = maybe(about, 'issueId', 'agentSession.issueId');
  const url = page(about.url);
  return {
    workspace,
    id,
    about,
    rest: {
      app,
      ...(on != null && { issue: on }),
      ...(isRecord(about.issue) ? described(about.issue) : {}),
      ...(url != null && { url }),
    },
  };
}

/**
 * Use Linear's assembled context when it fits. Otherwise preserve the initiating comment,
 * or the delegated issue's description, rather than the start of the context alone.
 */
function sessionCreated(body: Body, limits: Limits): Occurrence {
  const { workspace, id, about, rest } = session(body);
  const thread = isRecord(about.comment) ? about.comment.body : undefined;
  const fallback = isRecord(about.issue) ? about.issue.description : undefined;
  const max = limits.linearSessionPrompt ?? limits.excerpt;
  const context = body.promptContext;
  const full = typeof context === 'string' && context.length <= max;
  const asked =
    (full ? excerpt(context, max, SHAPES) : undefined) ??
    excerpt(thread, max, SHAPES) ??
    excerpt(fallback, max, SHAPES) ??
    (full ? undefined : excerpt(context, max, SHAPES));
  return {
    type: 'linear.agent_session.created',
    item: { provider: 'linear', kind: 'session', id },
    key: identity(workspace, 'linear.agent_session.created', id),
    workspace,
    actor: person(about.creator),
    occurredAt: time(about, 'createdAt', 'agentSession.createdAt'),
    ...rest,
    ...(asked != null && { text: asked }),
  };
}

/** A person wrote into a session that already exists, or asked the agent to stop. */
function sessionPrompted(body: Body, limits: Limits): Occurrence {
  const { workspace, id, rest } = session(body);
  const activity = record(body, 'agentActivity', 'agentActivity');
  const said = uuid(activity, 'id', 'agentActivity.id');
  const content = isRecord(activity.content) ? activity.content : undefined;
  const asked = excerpt(content?.body, limits.linearSessionPrompt ?? limits.excerpt, SHAPES);
  return {
    type: 'linear.agent_session.prompted',
    item: { provider: 'linear', kind: 'session', id },
    /** One prompt is one activity, so the activity's id tells two prompts in a session apart. */
    key: identity(workspace, 'linear.agent_session.prompted', said),
    workspace,
    actor: person(record(activity, 'user', 'agentActivity.user')),
    occurredAt: time(activity, 'createdAt', 'agentActivity.createdAt'),
    ...rest,
    ...(asked != null && { text: asked }),
    ...(activity.signal === 'stop' && { stop: true }),
  };
}

const READERS: Readonly<Record<EventType, Reader>> = {
  'linear.issue.create': issue('linear.issue.create'),
  'linear.issue.update': issue('linear.issue.update'),
  'linear.comment.create': comment,
  'linear.agent_session.created': sessionCreated,
  'linear.agent_session.prompted': sessionPrompted,
};

/** Linear's `type`, then its `action`, to the reader of that event. */
const SOURCES: ReadonlyMap<string, ReadonlyMap<string, Reader>> = LINEAR_EVENT_TYPES.reduce(
  (sources, type) => {
    const { event, action } = catalog[type];
    const actions = sources.get(event) ?? new Map<string, Reader>();
    actions.set(action, READERS[type]);
    return sources.set(event, actions);
  },
  new Map<string, Map<string, Reader>>(),
);

/**
 * Reads one verified Linear body into the catalog's event. The body says what it is in its own
 * `type` and `action`, which are signed with the rest of it, so nothing outside the body is
 * consulted. It never throws for what the body contains.
 */
export function normalize(json: unknown, limits: Limits = LIMITS): Outcome {
  if (!isRecord(json)) {
    return { ok: false, error: { code: 'malformed', field: 'body' } };
  }
  if (typeof json.type !== 'string') {
    return { ok: false, error: { code: 'malformed', field: 'type' } };
  }
  if (typeof json.action !== 'string') {
    return { ok: false, error: { code: 'malformed', field: 'action' } };
  }
  const actions = SOURCES.get(json.type);
  if (actions == null) {
    return { ok: false, error: { code: 'ignored', reason: 'event' } };
  }
  const read = actions.get(json.action);
  if (read == null) {
    return { ok: false, error: { code: 'ignored', reason: 'action' } };
  }
  try {
    const value = read(json, limits);
    return value == null
      ? { ok: false, error: { code: 'ignored', reason: 'item' } }
      : { ok: true, value: [value] };
  } catch (error) {
    if (error instanceof Malformed) {
      return { ok: false, error: { code: 'malformed', field: error.field } };
    }
    throw error;
  }
}

/**
 * The Linear events an agent can be subscribed to, by stored id. A session is answered inside
 * Linear: its run's answer is posted back as the session's response (see the source's reply).
 */
export const OFFERED = [
  'linear.issue.create',
  'linear.issue.update',
  'linear.comment.create',
  'linear.agent_session.created',
  'linear.agent_session.prompted',
] as const satisfies readonly (EventType & AgentEventType)[];

type Offered = (typeof OFFERED)[number];

/** What the registry lists of Linear: each offered event's own name for it. */
export const entries: Readonly<Record<Offered, Entry>> = {
  'linear.issue.create': catalog['linear.issue.create'],
  'linear.issue.update': catalog['linear.issue.update'],
  'linear.comment.create': catalog['linear.comment.create'],
  'linear.agent_session.created': catalog['linear.agent_session.created'],
  'linear.agent_session.prompted': catalog['linear.agent_session.prompted'],
};

const offered: ReadonlySet<string> = new Set(OFFERED);

/**
 * One Linear event as routing and a turn take it. The workspace is the install, the issue's
 * identifier is how the item is shown, and the actor is shown by name with Linear's id for them
 * beside it, since a name is not an identity. What only Linear's own handling needs (the
 * comment's author, the delegate, the changed fields) stays on the event this was read from.
 */
function routed(event: Occurrence & { type: Offered }): Routed {
  const { actor, team } = event;
  return {
    type: event.type,
    item: { provider: 'linear', kind: event.item.kind, id: event.item.id },
    actor: {
      ...(actor.id != null && { id: actor.id }),
      login: actor.name ?? actor.id ?? actor.kind,
      bot: actor.bot,
    },
    installation: event.workspace,
    occurredAt: event.occurredAt,
    ...(event.identifier != null && { label: event.identifier }),
    ...(team != null && { team: { id: team.id, ...(team.key != null && { key: team.key }) } }),
    ...(event.title != null && { title: event.title }),
    ...(event.state != null && { state: event.state }),
    ...(event.url != null && { url: event.url }),
    ...(event.text != null && { text: event.text }),
    ...(event.labels != null && { labels: [...event.labels] }),
    ...(event.author != null && { author: event.author }),
    // A person asked the session to stop: its running turn ends, and no run starts.
    ...(event.stop === true && { stop: true }),
  };
}

/**
 * Linear's reading of a body, as the shared catalog takes it: each event an agent can be
 * subscribed to, in the shared shape. A body of an event no agent can be subscribed to yet,
 * such as an agent session, is `ignored` as an event nothing listens for.
 */
export function offer(outcome: Outcome): Read {
  if (!outcome.ok) {
    return outcome;
  }
  const events = outcome.value.filter((event): event is Occurrence & { type: Offered } =>
    offered.has(event.type),
  );
  if (events.length === 0) {
    return { ok: false, error: { code: 'ignored', reason: 'event' } };
  }
  return { ok: true, value: events.map(routed) };
}

/**
 * Whether an event is the receiving app's own doing: its app user or its OAuth client is the
 * actor, or a comment was written as its app user. An agent's replies come back as comment and
 * issue events, and one that woke the agent would answer itself without end, so the caller
 * drops these before any subscription is matched. The ids are the connection's, recorded at
 * install; with neither known nothing can be told and the answer is `false`.
 */
export function own(event: Occurrence, app: { user?: string; client?: string }): boolean {
  const user = app.user?.toLowerCase();
  const ids = [user, app.client?.toLowerCase()];
  const { id } = event.actor;
  return (id != null && ids.includes(id)) || (event.author != null && event.author === user);
}
