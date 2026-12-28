import { createHash, randomUUID } from 'node:crypto';
import type { Harness } from './harness.mts';
import type { Json } from './json.mts';
import { CHANNEL_TOKEN } from './server.mts';
import { at, text } from './json.mts';

/**
 * A Slack connection of an agent, with the account that its owner linked to a person in Slack. The
 * test is the gateway that takes messages from Slack and hands them to the app. Needs `slack`.
 */
export async function connectSlack(harness: Harness, agent: string) {
  const { db } = harness.store;
  const channelId = randomUUID();
  const slack = { teamId: 'T1', appId: 'A1' };
  const actor = { ...slack, externalUserId: `U${channelId.slice(0, 8)}` };
  /* The app writes it with a person's first channel. Without it their account counts as deleted. */
  const account = createHash('sha256')
    .update(JSON.stringify([null, harness.owner.id, null]))
    .digest('hex');
  await db
    .collection<{ _id: string }>('responsescopes')
    .updateOne(
      { _id: account },
      { $setOnInsert: { closed: false, revision: 0 } },
      { upsert: true },
    );
  await db.collection('agentchannels').insertOne({
    channelId,
    agentId: agent,
    createdBy: harness.owner.id,
    type: 'slack',
    status: 'active',
    credentialMode: 'per_user',
    revision: 'one',
    slack: { ...slack, botUserId: 'B1', appIdVerified: true },
    createdAt: new Date(),
  });
  await db.collection('channelidentities').insertOne({
    tenantId: '_',
    revision: 'one',
    identity: { ...actor, tenantId: '_', channelId, channelRevision: 'one', agentId: agent },
    scope: 'workspace',
    originChannelId: channelId,
    linkId: randomUUID(),
    state: 'active',
    ticketHash: randomUUID(),
    ticketExpiresAtMs: Date.now(),
    expiresAtMs: Date.now() + 3_600_000,
    userId: harness.owner.id,
  });

  const post = (path: string, body: Json) =>
    harness.client.expect(`/api/channels/service/${channelId}/runs${path}`, {
      token: CHANNEL_TOKEN,
      body,
    });

  /** Sends a message of the person. Slack may send the same event again. */
  const say = (eventId: string, input: string) =>
    post('', {
      eventId,
      externalChannelId: 'D1',
      externalThreadKey: `D1:${eventId}`,
      externalMessageKey: `D1:${eventId}`,
      actor,
      input,
    });

  /** Takes the next message, and reads what to send for it: a request and a key for it alone. */
  const prepare = async (threadContext?: string) => {
    const claimed = await post('/claim', { owner: 'gateway' });
    const fence = at(claimed, 'fence') as Json;
    const path = `/${text(fence, 'runId')}`;
    const prepared = await post(`${path}/response/prepare`, {
      fence,
      ...(threadContext && { threadContext }),
    });
    return { fence, path, claimed, prepared };
  };

  /** Starts the response, and follows it until it has ended. */
  const answer = async ({ fence, path, prepared }: Awaited<ReturnType<typeof prepare>>) => {
    const response = await harness.client.expect('/api/agents/v1/responses', {
      token: text(prepared, 'apiKey'),
      headers: { 'Idempotency-Key': text(prepared, 'requestKey') },
      body: at(prepared, 'request') as Json,
    });
    const responseId = text(response, 'id');
    const seen = [await post(`${path}/response/bind`, { fence, responseId })];
    const deadline = Date.now() + 30_000;
    while (at(seen.at(-1), 'snapshot', 'status') !== 'completed') {
      if (Date.now() > deadline) throw new Error(`Not answered: ${JSON.stringify(seen.at(-1))}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
      seen.push(await post(`${path}/advance`, { fence }));
    }
    return { response, seen };
  };

  return { say, prepare, answer };
}
