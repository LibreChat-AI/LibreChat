import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { Inbound, Lifecycle, Provider, Rejected, Verdict, Verified } from '../provider';
import type { Limits, Occurrence, Outcome } from '../occurrence';
import type { GitHubSettings } from './settings';
import { gitHubItemLabel, pullRequestLabel } from './watch';
import { entries, read as readEvent } from './catalog';
import { gitHubKey, resolveGitHub } from './settings';
import { CONNECTION_ID, openGitHub } from './source';
import { isId, parseItemKey } from '../item';
import { gitHubCallback } from './setup';

/** `sha256=` and the 64 hex digits of an HMAC-SHA256, which is all GitHub sends there. */
const SIGNATURE = /^sha256=([0-9a-f]{64})$/i;
const EVENT = /^[a-z_]{1,64}$/;
/** GitHub sends a GUID; anything that is not a short plain token is left out. */
const DELIVERY = /^[A-Za-z0-9-]{1,64}$/;

/**
 * The bytes each verified delivery was checked over, kept here and not on the value handed
 * out: `parse` reads these, so a buffer the caller reuses after `verify` cannot change what
 * is read, and an object that did not come from `verify` has no entry.
 */
const bodies = new WeakMap<Verified, Uint8Array>();
const decoder = new TextDecoder('utf-8', { fatal: true });

/** A header sent once; `undefined` when it is absent or repeated. */
function single(headers: Inbound['headers'], name: string): string | undefined {
  const value = headers[name];
  return typeof value === 'string' ? value : undefined;
}

function reject(reason: Rejected): Verdict {
  return { ok: false, error: { code: 'signature', reason } };
}

/**
 * GitHub signs the request body with the app's webhook secret and sends the HMAC in
 * `X-Hub-Signature-256`. Nothing else is signed: `X-GitHub-Event` and `X-GitHub-Delivery`
 * are plain headers and there is no signed time, so a delivery cannot be dated, and its
 * identity is the body's digest.
 */
function verify(inbound: Inbound, secret: string): Verdict {
  if (secret.length === 0) {
    throw new Error('A webhook secret is required to verify a delivery');
  }
  const sent = single(inbound.headers, 'x-hub-signature-256');
  if (sent == null) {
    return reject(inbound.headers['x-hub-signature-256'] == null ? 'missing' : 'malformed');
  }
  const match = SIGNATURE.exec(sent);
  if (match == null) {
    return reject('malformed');
  }
  const body = new Uint8Array(inbound.body);
  const expected = createHmac('sha256', secret).update(body).digest();
  if (!timingSafeEqual(expected, Buffer.from(match[1], 'hex'))) {
    return reject('mismatch');
  }
  const event = single(inbound.headers, 'x-github-event');
  const delivery = single(inbound.headers, 'x-github-delivery');
  const verified: Verified = Object.freeze({
    provider: 'github',
    digest: createHash('sha256').update(body).digest('hex'),
    ...(delivery != null && DELIVERY.test(delivery) && { delivery }),
    ...(event != null && EVENT.test(event) && { event }),
  });
  bodies.set(verified, body);
  return { ok: true, value: verified };
}

function malformed(field: string): Outcome {
  return { ok: false, error: { code: 'malformed', field } };
}

/** The JSON a verified body holds, or `undefined` when it is not UTF-8 JSON. */
function read(verified: Verified): unknown {
  const body = bodies.get(verified);
  if (body == null) {
    throw new Error('Only a delivery that verify passed can be read');
  }
  try {
    return JSON.parse(decoder.decode(body));
  } catch {
    /** The parser's message quotes the text around the fault, so it is dropped whole. */
    return undefined;
  }
}

type InstallBody = {
  action?: unknown;
  repository?: unknown;
  installation?: { id?: unknown; app_id?: unknown; account?: unknown } | null;
};

/**
 * The install an `installation` delivery names, whatever its action: the caller asks GitHub for
 * the install's current state rather than trusting the action, so an older delivery arriving
 * late cannot undo a newer change. The event header is not signed, and many signed events name
 * their install, so the body must also be shaped as only this event's is: an action, the whole
 * installation object with its `app_id` and `account`, and no repository. Every other event
 * carries only the install's id, so a relabelled delivery never reads as one.
 */
function lifecycle(verified: Verified): Lifecycle | null {
  if (verified.event !== 'installation') {
    return null;
  }
  const json = read(verified) as InstallBody | null | undefined;
  if (json == null || typeof json !== 'object' || json.repository !== undefined) {
    return null;
  }
  const install = json.installation;
  const id = install?.id;
  if (
    typeof json.action !== 'string' ||
    typeof id !== 'number' ||
    !Number.isSafeInteger(id) ||
    id <= 0 ||
    typeof install?.app_id !== 'number' ||
    install.account == null ||
    typeof install.account !== 'object'
  ) {
    return null;
  }
  return { installation: String(id) };
}

/**
 * The event header is not signed, so it is only a claim about the body. The catalog reads a
 * body by the fields its event defines, and no listed event's body has the fields of
 * another, so a relabelled delivery is `ignored` or `malformed` and never an event.
 */
function parse(verified: Verified, limits?: Limits): Outcome {
  if (!bodies.has(verified)) {
    throw new Error('parse takes only a delivery that verify passed');
  }
  if (verified.event == null) {
    return malformed('x-github-event');
  }
  const json = read(verified);
  if (json === undefined) {
    return malformed('body');
  }
  return readEvent(verified.event, json, limits);
}

/** A delivery's install: every tenant shares the app, so the events it carries must agree. */
function installationOf(occurrences: readonly Occurrence[]): string | null {
  const ids = new Set(occurrences.map((occurrence) => occurrence.installation));
  if (ids.size !== 1) return null;
  const [id] = ids;
  return id == null ? null : String(id);
}

/**
 * An installation id as GitHub's API takes it, a positive integer; or a token connection's own
 * id, which is asked about with its token. `null` for anything else.
 */
function installation(stored: string): number | string | null {
  if (CONNECTION_ID.test(stored)) return stored;
  const id = Number(stored);
  return isId(id) ? id : null;
}

/**
 * GitHub has installs, so what a provider with none leaves out is always there; and its events
 * are listed by exactly its own stored ids, so the registry can hold every provider's together
 * to the full list.
 */
type GitHub = Provider<GitHubSettings> &
  Required<Pick<Provider, 'lifecycle' | 'installs'>> & { entries: typeof entries };

export const github: GitHub = {
  name: 'github',
  title: 'GitHub',
  entries,
  follows: {
    named: 'its page URL, or owner/name#number',
    kinds: {
      pr: {
        name: 'pull request',
        events: {
          'github.pull_request_review.submitted': 'a review',
          'github.pull_request_review_comment.created': 'a comment on its code',
          'github.issue_comment.created': 'a comment in its conversation',
          'github.check_suite.completed': 'its checks finished',
          'github.pull_request.closed': 'merged or closed',
        },
      },
      issue: {
        name: 'issue',
        events: { 'github.issues.commented': 'a comment', 'github.issues.reopened': 'reopened' },
      },
    },
  },
  /** A check suite reports on a commit, whoever pushed it. */
  actorless: ['github.check_suite.completed'],
  /** A repository by GitHub's numeric id, which survives a rename; its name is the label. */
  group: (occurrence, by) =>
    by === 'repository' && occurrence.repo != null
      ? { key: `github:repo:${occurrence.repo.id}`, label: occurrence.repo.name }
      : null,
  replyDestination: ({ item, thread }) => {
    const target = parseItemKey(item);
    if (target == null || (thread != null && !isId(Number(thread)))) return;
    if (target.kind === 'issue') {
      return thread == null ? 'a comment on the GitHub issue that triggered this run' : undefined;
    }
    return thread == null
      ? 'a comment on the GitHub pull request that triggered this run'
      : 'a reply in the GitHub pull request review thread that triggered this run';
  },
  installs: { of: installationOf, read: installation },
  addressed: true,
  verify,
  read: readEvent,
  parse,
  lifecycle,
  callback: gitHubCallback,
  reference: (input, settings) => pullRequestLabel(input, settings?.host),
  followable: (input, settings) => gitHubItemLabel(input, settings?.host),
  settings: resolveGitHub,
  key: gitHubKey,
  open: openGitHub,
};
