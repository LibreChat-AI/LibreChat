import { expect, test } from '@playwright/test';
import type { APIRequestContext } from '@playwright/test';
import type { ObjectId } from 'mongodb';
import type { Payload } from '../../../../packages/api/src/agents/events/fixtures.helper';
import {
  REPO,
  stage,
  review,
  deliver,
  INGRESS,
  subscribe,
  latestRuns,
  SUBSCRIPTIONS,
  undoAfterEach,
  setRuntimeEvents,
  restoreRuntimeEvents,
} from '../events.helpers';
import { getAccessToken } from '../helpers';
import { withMongo } from '../db';

const GIT_HOST = `localhost:${process.env.E2E_GIT_HOST_PORT || '8793'}`;
/** The account's own token the fake accepts (`fake-github-app.js`). */
const ACCOUNT_TOKEN = 'ghp_e2eEventsAccountToken';
/** The same account's token without the Webhooks permission (`fake-github-app.js`). */
const TOKEN_WITHOUT_WEBHOOKS = 'ghp_e2eEventsTokenWithoutWebhooks';
const TOKENS = '/api/agents/events/setup/tokens';

/**
 * A review as a repository's own webhook sends it: GitHub names an installation only in what it
 * sends a GitHub App.
 */
function repositoryReview(id: number): Payload {
  const body = { ...review(71, id) };
  delete body.installation;
  return body;
}

interface FakeHook {
  id: number;
  active: boolean;
  events: string[];
  config: { url: string; secret: string; content_type?: string };
}

/** The webhooks the fake GitHub holds on the repository. */
async function hooks(request: APIRequestContext): Promise<FakeHook[]> {
  const response = await request.get(`https://${GIT_HOST}/__hooks`, { ignoreHTTPSErrors: true });
  const held = (await response.json()) as FakeHook[];
  await response.dispose();
  return held;
}

async function forgetHooks(request: APIRequestContext): Promise<void> {
  const response = await request.delete(`https://${GIT_HOST}/__hooks`, {
    ignoreHTTPSErrors: true,
    // This fixture route only clears the array, so replaying it after a reset is safe.
    maxRetries: 1,
  });
  await response.dispose();
}

/**
 * A GitHub connection made with an account's own token, against the fake GitHub
 * (`e2e/setup/fake-github-app.js`): the deployment makes the repository's webhook itself, with
 * a secret and an address of the connection's own, and deletes it when the connection goes.
 * Signatures, the reconcile job, routing, the trigger queue and the run are real.
 */
test.describe('agent events over a token connection', () => {
  test.use({ actionTimeout: 15_000 });
  const undo = undoAfterEach();

  test('a token connection makes its webhook, takes a signed delivery at its own address, and deletes the webhook when removed @scenario:token-connection-webhook-lifecycle', async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    await page.goto('/c/new');
    const token = await getAccessToken(page);
    const headers = { Authorization: `Bearer ${token}` };
    undo.push((api) => restoreRuntimeEvents(api, token));
    await setRuntimeEvents(request, token, {
      connections: { kinds: ['github_app', 'linear_app', 'webhook', 'github_token'] },
      // A one-second request timeout makes the removal's grace period three seconds.
      github: { requestTimeoutSeconds: 1 },
    });
    undo.push(forgetHooks);
    await forgetHooks(request);
    const staged = await stage(request, token, 'Events token');
    undo.push(staged.cleanup);

    /** The account's token is checked with GitHub, and the connection is the caller's own. */
    const refused = await request.post(TOKENS, {
      headers,
      data: { token: 'ghp_notTheAccountsToken' },
      failOnStatusCode: false,
    });
    expect(refused.status()).toBe(400);
    const created = await request.post(TOKENS, {
      headers,
      data: { token: ACCOUNT_TOKEN, name: 'Widgets by token' },
    });
    expect(created.status(), await created.text()).toBe(201);
    const connection = ((await created.json()) as { id: string }).id;
    const record = await withMongo((db) =>
      db.collection<{ _id: ObjectId }>('agenteventconnections').findOne({ id: connection }),
    );
    expect(record).not.toBeNull();
    const resourceId = (record as { _id: ObjectId })._id;
    /** What the job removes once it is done, put away by hand if the test stopped before that. */
    const leftovers = () =>
      withMongo(async (db) => ({
        records: await db.collection('agenteventconnections').countDocuments({ id: connection }),
        entries: await db.collection('aclentries').countDocuments({ resourceId }),
      }));
    undo.push(() =>
      withMongo(async (db) => {
        await db.collection('aclentries').deleteMany({ resourceId });
        await db.collection('agenteventconnections').deleteOne({ id: connection });
      }),
    );
    expect((await leftovers()).entries).toBeGreaterThan(0);

    /**
     * A token without the Webhooks permission connects, since GitHub knows its account, but a
     * subscription it could make no webhook for is refused before anything is saved.
     */
    const unhooked = await request.post(TOKENS, {
      headers,
      data: { token: TOKEN_WITHOUT_WEBHOOKS, name: 'Widgets without webhooks' },
    });
    expect(unhooked.status(), await unhooked.text()).toBe(201);
    const without = ((await unhooked.json()) as { id: string }).id;
    undo.push(() =>
      withMongo(async (db) => {
        const row = await db
          .collection<{ _id: ObjectId }>('agenteventconnections')
          .findOne({ id: without });
        if (row != null) await db.collection('aclentries').deleteMany({ resourceId: row._id });
        await db.collection('agenteventconnections').deleteOne({ id: without });
      }),
    );
    const blocked = await request.post(SUBSCRIPTIONS, {
      headers,
      data: {
        connection: without,
        agentId: staged.agent.id,
        events: ['github.pull_request_review.submitted'],
        prompt: 'E2E_REPLY:event-turn Say what changed on this pull request.',
        filters: { repositories: [REPO] },
      },
      failOnStatusCode: false,
    });
    expect(blocked.status()).toBe(403);
    // Where, and what the token lacks there, as names the client words: never GitHub's text.
    expect(await blocked.json()).toEqual({
      code: 'subscription_hooks',
      detail: { target: REPO, need: 'repository_hooks' },
    });
    expect(await hooks(request)).toEqual([]);

    /**
     * Subscribing on the repository with the token scoped to webhooks makes its webhook, aimed at
     * the connection's own address, though the repository reads `admin: false` for it.
     */
    const subscription = await subscribe(request, token, {
      connection,
      agentId: staged.agent.id,
      filters: { repositories: [REPO] },
    });
    await expect
      .poll(async () => (await hooks(request)).length, { timeout: 30_000, intervals: [250, 500] })
      .toBe(1);
    const [hook] = await hooks(request);
    const address = `${INGRESS}/${encodeURIComponent(connection)}`;
    expect(hook.active).toBe(true);
    expect(new URL(hook.config.url).pathname).toBe(address);
    expect(hook.events).toEqual(
      expect.arrayContaining(['pull_request_review', 'pull_request_review_comment', 'check_suite']),
    );

    /** The app's secret is not this webhook's: signed with it, the delivery is refused. */
    const forged = await deliver(
      request,
      'pull_request_review',
      repositoryReview(7101),
      undefined,
      address,
    );
    expect(forged).toEqual({ status: 401, body: { code: 'signature' } });

    /** Signed with the webhook's own secret, it starts a run. */
    const secret = hook.config.secret;
    const routed = await deliver(
      request,
      'pull_request_review',
      repositoryReview(7102),
      secret,
      address,
    );
    expect(routed.status).toBe(202);
    expect(routed.body).toEqual({ code: 'routed', enqueued: 1, duplicates: 0, skipped: {} });
    await expect
      .poll(async () => (await latestRuns(request, token, subscription.id)).map((r) => r.status), {
        timeout: 60_000,
        intervals: [250, 500, 1000],
      })
      .toEqual(['success']);

    /** Removing the connection deletes its webhook, and its address takes nothing more. */
    const removed = await request.delete(`${TOKENS}/${encodeURIComponent(connection)}`, {
      headers,
    });
    expect(removed.status(), await removed.text()).toBe(200);
    await expect
      .poll(async () => (await hooks(request)).length, { timeout: 30_000, intervals: [250, 500] })
      .toBe(0);
    const late = await deliver(
      request,
      'pull_request_review',
      repositoryReview(7103),
      secret,
      address,
    );
    expect(late.status).toBe(401);

    /**
     * Its record stays as a tombstone until a sweep after the grace period finds nothing at
     * GitHub; then the record and its access entries go. Asking again for the removal, as an
     * owner may, wakes the job instead of waiting for its timer.
     */
    await expect
      .poll(
        async () => {
          await request.delete(`${TOKENS}/${encodeURIComponent(connection)}`, {
            headers,
            failOnStatusCode: false,
          });
          return leftovers();
        },
        { timeout: 45_000, intervals: [1000, 2000] },
      )
      .toEqual({ records: 0, entries: 0 });
  });
});
