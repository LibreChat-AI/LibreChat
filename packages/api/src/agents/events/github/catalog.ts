import type { AgentEventType } from 'librechat-data-provider';
import type { Actor, Entry, Limits, Occurrence, Outcome, Repo } from '../occurrence';
import { excerpt, line, link } from '../text';
import { LIMITS } from '../occurrence';
import { isId } from '../item';

/** Longest pull request title kept. */
const TITLE = 256;
/** Longest account name kept; GitHub's own limit is well under it. */
const LOGIN = 100;
/** Longest branch name kept; a longer one is left out. Git's own limit on a ref is 255 bytes. */
const BRANCH = 255;
/** Longest label name kept, and most labels kept, in the order GitHub lists them. */
const LABEL = 100;
const LABELS = 100;

const WORD = /^[a-z_]{1,32}$/i;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
/** `owner/name`. An owner has no dots, and a name is never `.` or `..`, so it is safe in a path. */
const REPOSITORY = /^[A-Za-z0-9_-]{1,100}\/(?!\.{1,2}$)[\w.-]{1,100}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/** The stored ids of GitHub's events, which a second provider's ids are never among. */
export type Listed = Extract<AgentEventType, `github.${string}`>;

/** GitHub's events an agent can be subscribed to, by stored id. */
export const entries: Readonly<Record<Listed, Entry>> = {
  'github.pull_request_review.submitted': {
    provider: 'github',
    event: 'pull_request_review',
    action: 'submitted',
  },
  'github.pull_request_review_comment.created': {
    provider: 'github',
    event: 'pull_request_review_comment',
    action: 'created',
  },
  'github.issue_comment.created': { provider: 'github', event: 'issue_comment', action: 'created' },
  'github.check_suite.completed': { provider: 'github', event: 'check_suite', action: 'completed' },
  'github.pull_request.closed': { provider: 'github', event: 'pull_request', action: 'closed' },
  'github.issues.opened': { provider: 'github', event: 'issues', action: 'opened' },
  'github.issues.reopened': { provider: 'github', event: 'issues', action: 'reopened' },
  'github.issues.commented': { provider: 'github', event: 'issue_comment', action: 'created' },
};

type Body = Record<string, unknown>;

/** What one reader takes from a payload; the rest of an occurrence is common to all of them. */
type Part = Pick<
  Occurrence,
  | 'actor'
  | 'occurredAt'
  | 'title'
  | 'state'
  | 'url'
  | 'text'
  | 'sha'
  | 'branch'
  | 'labels'
  | 'thread'
  | 'author'
> & {
  number: number;
  /** Set on an issue; a part about a pull request leaves it out. */
  kind?: 'issue';
};

/**
 * The app a comment was written through, as `app:<id>`, so the deployment's own app's
 * replies are told apart from people's. GitHub names it on a comment an app posted.
 */
function via(comment: Body): string | undefined {
  const app = isRecord(comment.performed_via_github_app) ? comment.performed_via_github_app : null;
  return app != null && isId(app.id) ? `app:${app.id}` : undefined;
}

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

function id(parent: Body, key: string, path: string): number {
  const value = parent[key];
  if (!isId(value)) {
    throw new Malformed(path);
  }
  return value;
}

function time(parent: Body, key: string, path: string): number {
  const value = parent[key];
  const at = typeof value === 'string' && TIMESTAMP.test(value) ? Date.parse(value) : NaN;
  if (!Number.isSafeInteger(at) || at < 0) {
    throw new Malformed(path);
  }
  return at;
}

/** A lower-cased enumeration value such as a verdict, or `undefined` for anything else. */
function word(value: unknown): string | undefined {
  return typeof value === 'string' && WORD.test(value) ? value.toLowerCase() : undefined;
}

function sha(value: unknown): string | undefined {
  return typeof value === 'string' && SHA.test(value) ? value.toLowerCase() : undefined;
}

/**
 * A name a filter compares exactly, such as a branch or a label: kept only as it stands, never
 * cut or cleaned, since a changed copy could match a filter the real name does not. One that is
 * too long, or that cleaning would change, is left out.
 */
function exact(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.length <= max && line(value, max) === value
    ? value
    : undefined;
}

/** The branch a pull request merges into, from its `base`, or `undefined` when it does not read. */
function branch(pull: Body): string | undefined {
  return isRecord(pull.base) ? exact(pull.base.ref, BRANCH) : undefined;
}

/** The names of a pull request's labels, or `undefined` when the payload has no list. */
function labels(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const names = new Set<string>();
  for (const label of value) {
    if (names.size >= LABELS) {
      break;
    }
    const name = isRecord(label) ? exact(label.name, LABEL) : undefined;
    if (name != null) {
      names.add(name);
    }
  }
  return Array.from(names);
}

function actor(parent: Body, key: string, path: string, association?: unknown): Actor {
  const user = record(parent, key, path);
  const login = line(user.login, LOGIN);
  if (login == null) {
    throw new Malformed(`${path}.login`);
  }
  if (typeof user.type !== 'string') {
    throw new Malformed(`${path}.type`);
  }
  const relation = word(association);
  return {
    id: id(user, 'id', `${path}.id`),
    login,
    bot: user.type === 'Bot',
    ...(relation != null && { association: relation }),
  };
}

function review(body: Body, limits: Limits): Part[] {
  const submitted = record(body, 'review', 'review');
  const pull = record(body, 'pull_request', 'pull_request');
  const state = word(submitted.state);
  if (state == null) {
    throw new Malformed('review.state');
  }
  return [
    {
      number: id(pull, 'number', 'pull_request.number'),
      actor: actor(submitted, 'user', 'review.user', submitted.author_association),
      occurredAt: time(submitted, 'submitted_at', 'review.submitted_at'),
      title: line(pull.title, TITLE),
      state,
      url: link(submitted.html_url),
      text: excerpt(submitted.body, limits.excerpt),
      sha: sha(submitted.commit_id),
      branch: branch(pull),
      labels: labels(pull.labels),
    },
  ];
}

function reviewComment(body: Body, limits: Limits): Part[] {
  const comment = record(body, 'comment', 'comment');
  const pull = record(body, 'pull_request', 'pull_request');
  return [
    {
      number: id(pull, 'number', 'pull_request.number'),
      actor: actor(comment, 'user', 'comment.user', comment.author_association),
      occurredAt: time(comment, 'created_at', 'comment.created_at'),
      title: line(pull.title, TITLE),
      url: link(comment.html_url),
      text: excerpt(comment.body, limits.excerpt),
      sha: sha(comment.commit_id),
      branch: branch(pull),
      labels: labels(pull.labels),
      // A reply goes under the thread's first comment: GitHub takes no reply to a reply.
      thread: String(
        isId(comment.in_reply_to_id) ? comment.in_reply_to_id : id(comment, 'id', 'comment.id'),
      ),
      author: via(comment),
    },
  ];
}

/** GitHub sends the same webhook for issues and pull requests, but subscriptions keep them separate. */
function issueComment(kind: 'pr' | 'issue') {
  return (body: Body, limits: Limits): Part[] => {
    const issue = record(body, 'issue', 'issue');
    const item = isRecord(issue.pull_request) ? 'pr' : 'issue';
    if (item !== kind) return [];
    const comment = record(body, 'comment', 'comment');
    return [
      {
        ...(kind === 'issue' && { kind }),
        number: id(issue, 'number', 'issue.number'),
        actor: actor(comment, 'user', 'comment.user', comment.author_association),
        occurredAt: time(comment, 'created_at', 'comment.created_at'),
        title: line(issue.title, TITLE),
        url: link(comment.html_url),
        text: excerpt(comment.body, limits.excerpt),
        labels: labels(issue.labels),
        author: via(comment),
      },
    ];
  };
}

/** The pull request's page, built from the repository's own address. */
function page(repository: Body, number: number): string | undefined {
  const home = link(repository.html_url);
  if (home == null || home.includes('#')) {
    return undefined;
  }
  return `${home.endsWith('/') ? home.slice(0, -1) : home}/pull/${number}`;
}

/**
 * A check suite names the pull requests its commit heads. Only those opened against the
 * delivering repository count: a number means nothing in another repository, and GitHub
 * lists none at all when the branch lives in a fork. Reading stops at `limits.fanout` of them.
 */
function checkSuite(body: Body, limits: Limits): Part[] {
  const suite = record(body, 'check_suite', 'check_suite');
  const pulls = suite.pull_requests;
  if (!Array.isArray(pulls)) {
    throw new Malformed('check_suite.pull_requests');
  }
  const repository = record(body, 'repository', 'repository');
  const home = id(repository, 'id', 'repository.id');
  /** Each pull request's number and the branch it merges into, in the order GitHub lists them. */
  const numbers = new Map<number, string | undefined>();
  for (const pull of pulls) {
    if (numbers.size >= limits.fanout) {
      break;
    }
    if (!isRecord(pull)) {
      throw new Malformed('check_suite.pull_requests');
    }
    const base = record(pull, 'base', 'check_suite.pull_requests.base');
    const repo = record(base, 'repo', 'check_suite.pull_requests.base.repo');
    const number = id(pull, 'number', 'check_suite.pull_requests.number');
    if (id(repo, 'id', 'check_suite.pull_requests.base.repo.id') === home && !numbers.has(number)) {
      numbers.set(number, branch(pull));
    }
  }
  if (numbers.size === 0) {
    return [];
  }
  const shared = {
    actor: actor(body, 'sender', 'sender'),
    occurredAt: time(suite, 'updated_at', 'check_suite.updated_at'),
    state: word(suite.conclusion),
    sha: sha(suite.head_sha),
  };
  return Array.from(numbers, ([number, into]) => ({
    ...shared,
    number,
    url: page(repository, number),
    branch: into,
  }));
}

function closed(body: Body): Part[] {
  const pull = record(body, 'pull_request', 'pull_request');
  if (typeof pull.merged !== 'boolean') {
    throw new Malformed('pull_request.merged');
  }
  // A fast reopen can clear closed_at before GitHub snapshots the close delivery.
  const at = !pull.merged && pull.closed_at === null ? 'updated_at' : 'closed_at';
  return [
    {
      number: id(pull, 'number', 'pull_request.number'),
      actor: actor(body, 'sender', 'sender'),
      occurredAt: time(pull, at, `pull_request.${at}`),
      title: line(pull.title, TITLE),
      state: pull.merged ? 'merged' : 'closed',
      url: link(pull.html_url),
      branch: branch(pull),
      labels: labels(pull.labels),
    },
  ];
}

/**
 * An issue opened, or opened again. GitHub sends a pull request's own opening as a
 * `pull_request` event, so an `issues` payload is about an issue; one that names a pull request
 * all the same is left out. The author's relation to the repository is the issue's, so it is
 * kept only when the account that acted is the one that wrote the issue.
 */
function issue(at: 'created_at' | 'updated_at') {
  return (body: Body, limits: Limits): Part[] => {
    const opened = record(body, 'issue', 'issue');
    if (isRecord(opened.pull_request)) {
      return [];
    }
    const author = record(opened, 'user', 'issue.user');
    const sender = record(body, 'sender', 'sender');
    const own = isId(author.id) && author.id === sender.id;
    return [
      {
        kind: 'issue',
        number: id(opened, 'number', 'issue.number'),
        actor: actor(body, 'sender', 'sender', own ? opened.author_association : undefined),
        occurredAt: time(opened, at, `issue.${at}`),
        title: line(opened.title, TITLE),
        url: link(opened.html_url),
        text: excerpt(opened.body, limits.excerpt),
        labels: labels(opened.labels),
      },
    ];
  };
}

const readers: Readonly<Record<Listed, (body: Body, limits: Limits) => Part[]>> = {
  'github.pull_request_review.submitted': review,
  'github.pull_request_review_comment.created': reviewComment,
  'github.issue_comment.created': issueComment('pr'),
  'github.check_suite.completed': checkSuite,
  'github.pull_request.closed': closed,
  'github.issues.opened': issue('created_at'),
  'github.issues.reopened': issue('updated_at'),
  'github.issues.commented': issueComment('issue'),
};

/** One webhook action can have mutually exclusive readers, selected by the item it names. */
const listed = new Map<string, Map<string, Listed[]>>();
for (const type of Object.keys(entries) as Listed[]) {
  const { event, action } = entries[type];
  const actions = listed.get(event) ?? new Map<string, Listed[]>();
  const types = actions.get(action) ?? [];
  types.push(type);
  actions.set(action, types);
  listed.set(event, actions);
}

/** The repository and installation a delivery came from, the same for each of its occurrences. */
interface Origin {
  repo: Repo;
  installation?: number;
}

function origin(body: Body): Origin {
  const repository = record(body, 'repository', 'repository');
  const name = repository.full_name;
  if (typeof name !== 'string' || !REPOSITORY.test(name)) {
    throw new Malformed('repository.full_name');
  }
  const installation = isRecord(body.installation) ? body.installation.id : undefined;
  return {
    repo: { id: id(repository, 'id', 'repository.id'), name },
    ...(isId(installation) && { installation }),
  };
}

function occurrence(type: Listed, from: Origin, part: Part): Occurrence {
  const {
    number,
    actor: by,
    occurredAt,
    title,
    state,
    url,
    text,
    sha: commit,
    branch: into,
    labels: tags,
    thread,
    author,
    kind = 'pr',
  } = part;
  return {
    type,
    item: { provider: 'github', kind, repo: from.repo.id, number },
    actor: by,
    ...from,
    occurredAt,
    ...(title != null && { title }),
    ...(state != null && { state }),
    ...(url != null && { url }),
    ...(text != null && { text }),
    ...(commit != null && { sha: commit }),
    ...(into != null && { branch: into }),
    ...(tags != null && { labels: tags }),
    ...(thread != null && { thread }),
    ...(author != null && { author }),
  };
}

/**
 * Reads one verified delivery: GitHub's name for the event (the `X-GitHub-Event` header) and
 * its parsed JSON body. A check suite that heads several pull requests yields one
 * occurrence for each; everything else yields one. `limits` defaults to `LIMITS`.
 *
 * It never throws for what a JSON payload contains and never returns payload text in an error,
 * so a failure is safe to log. The caller must have verified the delivery's signature first:
 * nothing here can tell a forged payload from a real one.
 */
export function read(event: string, body: unknown, limits: Limits = LIMITS): Outcome {
  const actions = listed.get(event);
  if (actions == null) {
    return { ok: false, error: { code: 'ignored', reason: 'event' } };
  }
  if (!isRecord(body)) {
    return { ok: false, error: { code: 'malformed', field: 'body' } };
  }
  if (typeof body.action !== 'string') {
    return { ok: false, error: { code: 'malformed', field: 'action' } };
  }
  const types = actions.get(body.action);
  if (types == null) {
    return { ok: false, error: { code: 'ignored', reason: 'action' } };
  }
  try {
    for (const type of types) {
      const parts = readers[type](body, limits);
      if (parts.length === 0) continue;
      const from = origin(body);
      return { ok: true, value: parts.map((part) => occurrence(type, from, part)) };
    }
    return { ok: false, error: { code: 'ignored', reason: 'item' } };
  } catch (error) {
    if (error instanceof Malformed) {
      return { ok: false, error: { code: 'malformed', field: error.field } };
    }
    throw error;
  }
}
