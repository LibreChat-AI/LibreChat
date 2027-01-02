import { createHmac, randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import type { RunGrantView } from 'librechat-data-provider';
import type { Payload } from '../../../packages/api/src/agents/events/fixtures.helper';
import type { RuntimeConfig } from './content-filters.helpers';
import {
  set,
  user,
  pullRequest,
  reviewSubmitted,
  suitePullRequest,
  checkSuiteCompleted,
  reviewCommentCreated,
} from '../../../packages/api/src/agents/events/fixtures.helper';
import { restoreRuntimeFilters, rewriteRuntimeConfig } from './content-filters.helpers';
import { openAgentBuilder, uniqueAgentName } from './agents.helpers';
import { GIT_HOST, GIT_HOST_URL } from './git.helpers';
import { withMongo } from './db';

/** The one repository, install and app the fake GitHub App host serves (`fake-github-app.js`). */
export const REPO = 'example-org/widgets';
export const ACCOUNT = 'example-org';
const INSTALLATION = 4400;
const CODE = 'e2e-events-code';

export const SUBSCRIPTIONS = '/api/agents/events/subscriptions';
const CONNECTIONS = '/api/admin/events/connections';
export const INGRESS = '/api/agents/events/in/github';

/** The model's reply to a turn whose instructions carry this marker (`fake-model.js`). */
const EVENT_PROMPT = 'E2E_REPLY:event-turn Say what changed on this pull request.';
export const EVENT_REPLY = 'E2E reply event-turn';

type Headers = { Authorization: string };
type Json = Record<string, unknown>;

const bearer = (token: string): Headers => ({ Authorization: `Bearer ${token}` });

async function json<T>(
  request: APIRequestContext,
  token: string,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  data?: Json,
): Promise<{ status: number; body: T }> {
  const response = await request.fetch(path, {
    method,
    headers: bearer(token),
    failOnStatusCode: false,
    ...(data && { data }),
  });
  const text = await response.text();
  const status = response.status();
  await response.dispose();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* an empty or plain answer stays as text */
  }
  return { status, body: body as T };
}

async function configured(request: APIRequestContext, token: string): Promise<boolean | undefined> {
  return (await json<{ configured?: boolean }>(request, token, 'GET', CONNECTIONS)).body.configured;
}

/** The base config with `interface.agentEvents` set, which the reload applies to the roles. */
function withAgentEvents(config: RuntimeConfig, allowed: boolean): RuntimeConfig {
  return {
    ...config,
    interface: {
      ...(config.interface as Json),
      agentEvents: { use: allowed, create: allowed },
    },
  };
}

/**
 * Turns agent events on for the whole server, with the fake GitHub App as its app, and lets the
 * lane's accounts subscribe an agent. The lane runs with events off, so a spec that calls this
 * runs in the serial project (`e2e/setup/serial.ts`) and calls `restoreRuntimeEvents` when it is
 * done.
 *
 * One reload carries both: the events block, and `interface.agentEvents`, which the reload grants
 * to the roles as a start would. The config may only name environment variables;
 * `playwright.config.mock.ts` puts the app's throwaway credentials in the server's environment.
 */
export async function setRuntimeEvents(
  request: APIRequestContext,
  token: string,
  /** More of the events block, such as how long a connection share is reused. */
  extra: Json = {},
  /** More of the agents block, such as the app people connect their own account with. */
  agents: Json = {},
): Promise<void> {
  await rewriteRuntimeConfig(request, token, (base) => {
    const config = withAgentEvents(base, true);
    const endpoints = (config.endpoints ?? {}) as Json;
    return {
      ...config,
      endpoints: {
        ...endpoints,
        agents: {
          ...(endpoints.agents as Json),
          ...agents,
          events: {
            ...extra,
            enabled: true,
            // The fake keeps no deliveries to ask for again.
            redeliver: { enabled: false },
            github: {
              ...(extra.github as Json),
              appId: '${E2E_EVENTS_APP_ID}',
              privateKey: '${E2E_EVENTS_APP_KEY}',
              webhookSecret: '${E2E_EVENTS_WEBHOOK_SECRET}',
              clientId: '${E2E_EVENTS_CLIENT_ID}',
              clientSecret: '${E2E_EVENTS_CLIENT_SECRET}',
              host: GIT_HOST,
              // Who may start a run is asked of the fake on every delivery, never remembered.
              accessTtlSeconds: 0,
            },
          },
        },
      },
    };
  });
  await expect
    .poll(() => configured(request, token), { timeout: 30_000, intervals: [100, 250, 500, 1000] })
    .toBe(true);
}

/** The agents block that lets people connect their account at the fake host. */
export const ACCOUNT_SIGN_IN: Json = {
  pullRequests: {
    host: GIT_HOST,
    oauth: { clientId: '${E2E_EVENTS_CLIENT_ID}', clientSecret: '${E2E_EVENTS_CLIENT_SECRET}' },
  },
};

/** Connects the signed-in user's account at the fake host; resolves to how to undo it. */
export async function connectAccount(page: Page, token: string): Promise<Undo> {
  const started = await json<{ url: string }>(
    page.request,
    token,
    'GET',
    '/api/pull-requests/oauth/connect',
  );
  expect(started.status, JSON.stringify(started.body)).toBe(200);
  const state = new URL(started.body.url).searchParams.get('state') ?? '';
  await page.goto(
    `/api/pull-requests/oauth/callback?${new URLSearchParams({ state, code: CODE })}`,
  );
  await expect(page).toHaveURL(/\/oauth\/success/);
  return async (api) => {
    await json(api, token, 'DELETE', '/api/pull-requests/oauth');
  };
}

/**
 * Puts the lane's own config and the roles' permission back, with events off. A reload keeps a
 * stored permission the file no longer names, as a start does, so the permission is withdrawn by
 * a reload that sets it false before the lane's own file is restored.
 */
export async function restoreRuntimeEvents(
  request: APIRequestContext,
  token: string,
): Promise<void> {
  await rewriteRuntimeConfig(request, token, (base) => withAgentEvents(base, false));
  await restoreRuntimeFilters(request, token);
  await expect
    .poll(() => configured(request, token), { timeout: 30_000, intervals: [100, 250, 500, 1000] })
    .toBe(false);
}

/**
 * Binds the fake app's install to the caller's tenant the way the Admin Panel does: start an
 * install for a signed state, then post the installation GitHub reported with the authorization
 * code. Returns the connection's id. An install already bound is returned as it is.
 */
export async function bindConnection(request: APIRequestContext, token: string): Promise<string> {
  const listed = await json<{ connections: Array<{ id: string; installation: string }> }>(
    request,
    token,
    'GET',
    CONNECTIONS,
  );
  const existing = listed.body.connections?.find(
    (connection) => connection.installation === String(INSTALLATION),
  );
  if (existing) {
    return existing.id;
  }
  const started = await json<{ url: string }>(request, token, 'POST', `${CONNECTIONS}/install`);
  expect(started.status, JSON.stringify(started.body)).toBe(200);
  const state = new URL(started.body.url).searchParams.get('state');
  const bound = await json<{ id: string }>(request, token, 'POST', CONNECTIONS, {
    installation: INSTALLATION,
    state,
    code: CODE,
  });
  expect(bound.status, JSON.stringify(bound.body)).toBe(201);
  return bound.body.id;
}

export async function removeConnection(
  request: APIRequestContext,
  token: string,
  id: string,
): Promise<void> {
  const removed = await json(request, token, 'DELETE', `${CONNECTIONS}/${encodeURIComponent(id)}`);
  expect([200, 204, 404]).toContain(removed.status);
}

export interface StoredSubscription {
  id: string;
  revision: number;
  enabled: boolean;
  watch?: boolean;
  madeBy?: 'agent';
  window?: { ms: number };
  when?: { match: 'all' | 'any'; rules: Record<string, unknown>[] };
}

/** The caller's subscriptions on one agent, and whether the deployment can record their runs. */
export async function listSubscriptions(
  request: APIRequestContext,
  token: string,
  agentId: string,
): Promise<{ recorded?: boolean; placeholders?: boolean; subscriptions: StoredSubscription[] }> {
  const listed = await json<{
    recorded?: boolean;
    placeholders?: boolean;
    subscriptions: StoredSubscription[];
  }>(request, token, 'GET', `${SUBSCRIPTIONS}?agentId=${encodeURIComponent(agentId)}`);
  expect(listed.status, JSON.stringify(listed.body)).toBe(200);
  return listed.body;
}

/**
 * Subscribes the agent to reviews, review comments and finished checks, over the REST route.
 * Each event starts its own conversation unless `group` says otherwise, as every scenario
 * written before grouping expects.
 */
export async function subscribe(
  request: APIRequestContext,
  token: string,
  input: {
    connection: string;
    agentId: string;
    watch?: boolean;
    window?: { ms: number };
    /** The instructions, in place of the lane's own `EVENT_PROMPT`. */
    prompt?: string;
    /** Conditions an event has to meet, as the subscription stores them. */
    when?: { match: 'all' | 'any'; rules: Record<string, unknown>[] };
    group?: { by: 'item' | 'event' | 'repository' | 'single'; only?: boolean };
    /** What happens after a run, such as posting its answer back. */
    after?: Array<{ kind: 'reply' }>;
    /** Which repositories it hears; a token connection makes a webhook on each. */
    filters?: { repositories?: string[] };
  },
): Promise<StoredSubscription> {
  const created = await json<StoredSubscription>(request, token, 'POST', SUBSCRIPTIONS, {
    events: [
      'github.pull_request_review.submitted',
      'github.pull_request_review_comment.created',
      'github.check_suite.completed',
    ],
    filters: { repositories: [REPO] },
    prompt: EVENT_PROMPT,
    actors: 'write',
    group: { by: 'event' },
    ...input,
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body;
}

/** The tool access the subscription's runs hold now, as its owner reads it. */
export async function grantOf(
  request: APIRequestContext,
  token: string,
  id: string,
): Promise<Pick<RunGrantView, 'state' | 'revision' | 'offer' | 'tools'>> {
  const path = `${SUBSCRIPTIONS}/${encodeURIComponent(id)}/grant`;
  const view = await json<RunGrantView>(request, token, 'GET', path);
  expect(view.status, JSON.stringify(view.body)).toBe(200);
  return view.body;
}

/**
 * Allows the subscription's runs every tool the agent has, as its owner does in the tool access
 * dialog. An agent without tools has nothing to allow.
 */
export async function allowTools(
  request: APIRequestContext,
  token: string,
  id: string,
): Promise<void> {
  const path = `${SUBSCRIPTIONS}/${encodeURIComponent(id)}/grant`;
  const { offer, revision, tools } = await grantOf(request, token, id);
  if (tools.offered.length === 0) return;
  const confirmed = await json(request, token, 'POST', path, {
    offerDigest: offer?.digest,
    expectedRevision: revision,
    lifetimeHours: 24,
    allow: {},
    tools: tools.offered,
  });
  expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
}

/** Takes back what the subscription's runs may use. */
export async function revokeTools(
  request: APIRequestContext,
  token: string,
  id: string,
): Promise<void> {
  const { revision } = await grantOf(request, token, id);
  const path = `${SUBSCRIPTIONS}/${encodeURIComponent(id)}/grant`;
  const revoked = await json(request, token, 'DELETE', path, { expectedRevision: revision });
  expect([200, 204]).toContain(revoked.status);
}

export async function removeSubscription(
  request: APIRequestContext,
  token: string,
  id: string,
): Promise<void> {
  const removed = await json(
    request,
    token,
    'DELETE',
    `${SUBSCRIPTIONS}/${encodeURIComponent(id)}`,
  );
  expect([200, 204, 404]).toContain(removed.status);
}

/** A comment the fake GitHub app was posted, as it keeps it. */
export interface PostedComment {
  repo: string;
  number: number;
  thread?: number;
  body: string;
}

/** The comments posted back on the fake GitHub app, oldest first. */
export async function postedComments(request: APIRequestContext): Promise<PostedComment[]> {
  const res = await request.get(`${GIT_HOST_URL}/__comments`, {
    ignoreHTTPSErrors: true,
    maxRetries: 1,
  });
  try {
    return (await res.json()) as PostedComment[];
  } finally {
    await res.dispose();
  }
}

/** GitHub's own addresses in a payload, moved to the fake host the app is registered on. */
function hosted(body: Payload): string {
  return JSON.stringify(body)
    .split('https://api.github.com')
    .join(`https://${GIT_HOST}/api/v3`)
    .split('https://github.com')
    .join(`https://${GIT_HOST}`);
}

/** A review submitted on pull request `number`, by an account with write access unless named. */
export function review(number: number, id: number, login = 'example-reviewer'): Payload {
  const body = reviewSubmitted();
  set(body, 'pull_request', pullRequest(number));
  set(body, 'review.id', id);
  set(body, 'review.user', user(login, 5002));
  set(body, 'sender', user(login, 5002));
  set(body, 'review.body', `Review ${id} on #${number}.`);
  set(body, 'review.html_url', `https://github.com/${REPO}/pull/${number}#pullrequestreview-${id}`);
  return body;
}

export function reviewComment(number: number, id: number): Payload {
  const body = reviewCommentCreated();
  set(body, 'pull_request', pullRequest(number));
  set(body, 'comment.id', id);
  set(body, 'comment.html_url', `https://github.com/${REPO}/pull/${number}#discussion_r${id}`);
  return body;
}

export function checks(number: number, id: number): Payload {
  const body = checkSuiteCompleted();
  set(body, 'check_suite.pull_requests', [suitePullRequest(number)]);
  set(body, 'check_suite.id', id);
  return body;
}

export interface Delivered {
  status: number;
  body: {
    code?: string;
    enqueued?: number;
    duplicates?: number;
    skipped?: Record<string, number>;
  };
}

/**
 * Posts one webhook delivery to the ingress the way GitHub does: the raw body, its event name
 * and a signature made with `secret`, the app's own webhook secret unless a scenario forges one.
 * `address` is the app's ingress unless the delivery is a token connection's own webhook.
 */
export async function deliver(
  request: APIRequestContext,
  event: 'pull_request_review' | 'pull_request_review_comment' | 'check_suite',
  payload: Payload,
  secret = process.env.E2E_EVENTS_WEBHOOK_SECRET ?? '',
  address = INGRESS,
): Promise<Delivered> {
  expect(secret, 'the lane sets the app webhook secret').not.toBe('');
  const raw = hosted(payload);
  const response = await request.post(address, {
    headers: {
      'content-type': 'application/json',
      'x-github-event': event,
      'x-github-delivery': randomUUID(),
      'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`,
    },
    data: raw,
    failOnStatusCode: false,
  });
  const text = await response.text();
  const status = response.status();
  await response.dispose();
  let body: Delivered['body'] = {};
  try {
    body = JSON.parse(text) as Delivered['body'];
  } catch {
    /* a refusal without a body */
  }
  return { status, body };
}

/** The subscription's queued deliveries that have not fired, run and ended yet. */
export function pendingDeliveries(subscriptionId: string): Promise<number> {
  return withMongo((db) =>
    db.collection('agenttriggerdeliveries').countDocuments({
      'envelope.event.source.id': subscriptionId,
      status: { $in: ['pending', 'leased', 'batched'] },
    }),
  );
}

/**
 * The user's conversations, oldest first, or with `agentId` only those with that agent. A check
 * that a scenario made no other conversation names its agent: a reply an earlier spec left
 * running saves its own conversation whenever it ends.
 */
export function conversationIds(userId: string, agentId?: string): Promise<string[]> {
  return withMongo(async (db) =>
    (
      await db
        .collection<{ conversationId: string }>('conversations')
        .find({ user: userId, ...(agentId != null && { agent_id: agentId }) })
        .sort({ createdAt: 1 })
        .project<{ conversationId: string }>({ conversationId: 1, _id: 0 })
        .toArray()
    ).map((conversation) => conversation.conversationId),
  );
}

/** How many messages the conversation holds, and whether the last is a finished reply. */
export function thread(conversationId: string): Promise<{ count: number; settled: boolean }> {
  return withMongo(async (db) => {
    const rows = await db
      .collection<{ isCreatedByUser?: boolean; unfinished?: boolean }>('messages')
      .find({ conversationId })
      .sort({ createdAt: 1 })
      .project<{ isCreatedByUser?: boolean; unfinished?: boolean }>({
        _id: 0,
        isCreatedByUser: 1,
        unfinished: 1,
      })
      .toArray();
    const last = rows[rows.length - 1];
    return {
      count: rows.length,
      settled: last != null && last.isCreatedByUser === false && last.unfinished !== true,
    };
  });
}

export interface RunLine {
  status: string;
  reason?: string;
  /** How posting its answer back went, for a run whose subscription replies. */
  reply?: { status: string; code?: string };
}

/** The subscription's latest runs, newest first: what its card's last-run line reads. */
export async function latestRuns(
  request: APIRequestContext,
  token: string,
  id: string,
): Promise<RunLine[]> {
  const listed = await json<{ runs: RunLine[] }>(
    request,
    token,
    'GET',
    `${SUBSCRIPTIONS}/${encodeURIComponent(id)}/runs`,
  );
  expect(listed.status, JSON.stringify(listed.body)).toBe(200);
  return listed.body.runs;
}

/** One step that puts back something a scenario changed, with a request context of its own. */
export type Undo = (request: APIRequestContext) => Promise<void>;

/**
 * The steps to run after each test of the file, newest first, whether the test passed, failed
 * or ran out of time. A scenario pushes one before it changes anything the next spec would see.
 * They get a request context of their own: the test's is closed by then when it timed out, and
 * events left on would reach every spec after this one.
 */
export function undoAfterEach(): Undo[] {
  const steps: Undo[] = [];
  test.afterEach(async ({ playwright, baseURL }) => {
    const request = await playwright.request.newContext({ baseURL });
    const failures: unknown[] = [];
    while (steps.length > 0) {
      // One step failing must not leave the ones behind it undone.
      await (steps.pop() as Undo)(request).catch((error: unknown) => failures.push(error));
    }
    await request.dispose();
    if (failures.length > 0) {
      throw failures[0];
    }
  });
  return steps;
}

export interface Stage {
  /** The signed-in user's id: the owner of everything the scenario makes. */
  userId: string;
  agent: { id: string; name: string };
  /** The fake app's install, bound to the tenant through the admin routes. */
  connection: string;
  /** Removes the agent, its subscriptions, the connection, and the conversations made since. */
  cleanup: Undo;
}

/**
 * What every events scenario starts from, once events are on: the fake app's install bound, and
 * an agent of the signed-in user's on the mock provider, holding `tools` and no others.
 */
export async function stage(
  request: APIRequestContext,
  token: string,
  label: string,
  tools: string[] = [],
): Promise<Stage> {
  const profile = await json<{ id?: string; _id?: string }>(request, token, 'GET', '/api/user');
  const userId = (profile.body.id ?? profile.body._id) as string;
  const before = new Set(await conversationIds(userId));
  const connection = await bindConnection(request, token);
  const name = uniqueAgentName(label);
  const created = await json<{ id: string }>(request, token, 'POST', '/api/agents', {
    name,
    provider: 'Mock Provider A',
    model: 'mock-model-a',
    tools,
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const agent = { id: created.body.id, name };
  const cleanup: Undo = async (api) => {
    const { subscriptions } = await listSubscriptions(api, token, agent.id);
    for (const subscription of subscriptions) {
      // A test that failed with a delivery still queued: let it end, so the conversation it
      // may start is among the ones removed below.
      await expect
        .poll(() => pendingDeliveries(subscription.id), { timeout: 30_000 })
        .toBe(0)
        .catch(() => undefined);
      await removeSubscription(api, token, subscription.id);
    }
    await json(api, token, 'DELETE', `/api/agents/${encodeURIComponent(agent.id)}`);
    await removeConnection(api, token, connection);
    const made = (await conversationIds(userId)).filter((id) => !before.has(id));
    await withMongo(async (db) => {
      await db.collection('messages').deleteMany({ conversationId: { $in: made } });
      await db.collection('conversations').deleteMany({ conversationId: { $in: made } });
    });
  };
  return { userId, agent, connection, cleanup };
}

/** Opens the agent builder on the agent and returns its Automations section. */
export async function openEvents(page: Page, agentName: string): Promise<Locator> {
  const form = await openAgentBuilder(page);
  await form.getByRole('combobox', { name: 'Agent', exact: true }).click();
  await page.getByRole('option', { name: agentName }).click();
  await expect(form.getByLabel('Agent name')).toHaveValue(agentName);
  const region = page.getByRole('region', { name: 'Automations', exact: true });
  await region.scrollIntoViewIfNeeded();
  return region;
}
