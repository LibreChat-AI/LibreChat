import '~/mcp/registry/__tests__/helpers/setupCredsEnv';
import mongoose from 'mongoose';
import { createHash } from 'node:crypto';
import { createModels } from '@librechat/data-schemas';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';
import { accessToken, clientSecret, createLinkFixture, digest, ids } from './link.helper';

describe.each(['standalone', 'replica set'])('Discord identity proof on %s', (topology) => {
  const db = new mongoose.Mongoose();
  const tenantId = 'proof';
  let mongo: MongoMemoryServer | MongoMemoryReplSet;
  let f: Awaited<ReturnType<typeof createLinkFixture>>;
  let session: string;
  let count = 0;
  const token = () => String(++count).padStart(43, 't');

  async function begin(sessionId = session) {
    const ticket = token();
    const row = await f.issue(ticket);
    const accepted = await f.scoped(() =>
      f.browser.accept({ userId: f.userId, name: 'Owner' }, ticket, row.revision),
    );
    if (!accepted.ok) throw new Error(accepted.error.code);
    const { view, ticketHash, applicationId } = accepted.value;
    const started = await f.scoped(() =>
      f.proof.start({
        userId: f.userId,
        sessionId,
        applicationId,
        ticketHash,
        revision: view.revision,
        expiresAtMs: view.expiresAtMs,
      }),
    );
    if (!started.ok) throw new Error(started.error.code);
    const url = new URL(started.value.url);
    return { ...started.value, url, state: url.searchParams.get('state') ?? '' };
  }
  const finish = (
    flow: Awaited<ReturnType<typeof begin>>,
    input: Partial<Parameters<typeof f.proof.finish>[0]> = {},
  ) =>
    f.scoped(() =>
      f.proof.finish({
        userId: f.userId,
        sessionId: session,
        state: flow.state,
        nonce: flow.nonce,
        verifier: flow.verifier,
        code: 'one-time-code',
        issuer: 'https://discord.com',
        ...input,
      }),
    );
  const active = () => f.scoped(() => db.models.DiscordConsent.countDocuments({ state: 'active' }));
  const dump = async () =>
    JSON.stringify(
      await Promise.all(
        Object.values(db.connection.collections).map((collection) => collection.find({}).toArray()),
      ),
    );

  beforeAll(async () => {
    mongo =
      topology === 'standalone'
        ? await MongoMemoryServer.create()
        : await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await db.connect(mongo.getUri(), { autoIndex: false });
    createModels(db);
  }, 60000);
  afterAll(async () => {
    await db.disconnect();
    await mongo?.stop();
  });
  beforeEach(async () => {
    for (const collection of Object.values(db.connection.collections))
      await collection.deleteMany({});
    f = await createLinkFixture(db, tenantId);
    session = String(new db.Types.ObjectId());
  });

  it('stores only hashes of the state and nonce and keeps the verifier out of storage', async () => {
    const flow = await begin();
    expect(flow.url.searchParams.get('code_challenge')).toBe(
      createHash('sha256').update(flow.verifier).digest('base64url'),
    );
    expect(flow.url.searchParams.get('scope')).toBe('identify');
    expect(flow.flowId).toBe(digest(flow.state));
    const stored = await f.scoped(() =>
      db.models.DiscordProof.findOne({}).select('+stateHash +nonceHash').lean<{
        stateHash: string;
        nonceHash: string;
        sessionId: string;
      }>(),
    );
    expect(stored).toMatchObject({
      stateHash: digest(flow.state),
      nonceHash: digest(flow.nonce),
      sessionId: session,
    });
    const documents = await dump();
    for (const value of [flow.state, flow.nonce, flow.verifier])
      expect(documents).not.toContain(value);
    expect((await f.row())?.state).toBe('accepted');
  });

  it('activates the consent when Discord names the account that ran /link', async () => {
    const flow = await begin();
    expect(await finish(flow)).toEqual({ ok: true, value: null });
    expect((await f.row())?.state).toBe('active');
    const [, init] = f.fetch.mock.calls[0];
    expect(new URLSearchParams(String(init.body)).get('code_verifier')).toBe(flow.verifier);
    expect(new URLSearchParams(String(init.body)).get('client_secret')).toBe(clientSecret);
    expect(await dump()).not.toContain(accessToken);
  });

  it('red team: another Discord account revokes the ticket and detaches the browser user', async () => {
    const flow = await begin();
    f.state.discordUser = ids.otherId;
    expect(await finish(flow)).toEqual({ ok: false, error: { code: 'identity_mismatch' } });
    const row = await f.row();
    expect(row?.state).toBe('revoked');
    expect(row?.userId).toBeUndefined();
    expect(await active()).toBe(0);
    f.state.discordUser = ids.actorId;
    expect(await finish(flow)).toEqual({ ok: false, error: { code: 'invalid_state' } });
    expect(await active()).toBe(0);
  });

  it('red team: a replayed callback cannot be finished twice', async () => {
    const flow = await begin();
    expect((await finish(flow)).ok).toBe(true);
    f.fetch.mockClear();
    expect(await finish(flow)).toEqual({ ok: false, error: { code: 'invalid_state' } });
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it('red team: another LibreChat user cannot finish the proof', async () => {
    const flow = await begin();
    const other = String(new db.Types.ObjectId());
    expect(await finish(flow, { userId: other })).toEqual({
      ok: false,
      error: { code: 'invalid_state' },
    });
    expect(f.fetch).not.toHaveBeenCalled();
    expect((await f.row())?.state).toBe('accepted');
    expect(await active()).toBe(0);
  });

  it('red team: another browser session cannot finish the proof and burns it', async () => {
    const flow = await begin();
    const other = String(new db.Types.ObjectId());
    expect(await finish(flow, { sessionId: other })).toEqual({
      ok: false,
      error: { code: 'invalid_state' },
    });
    expect(await finish(flow)).toEqual({ ok: false, error: { code: 'invalid_state' } });
    expect(f.fetch).not.toHaveBeenCalled();
    expect(await active()).toBe(0);
  });

  it('red team: a wrong nonce or state does not finish or consume the proof', async () => {
    const flow = await begin();
    expect(await finish(flow, { nonce: 'n'.repeat(43) })).toEqual({
      ok: false,
      error: { code: 'invalid_state' },
    });
    expect(await finish(flow, { state: 's'.repeat(43) })).toEqual({
      ok: false,
      error: { code: 'invalid_state' },
    });
    expect((await finish(flow)).ok).toBe(true);
  });

  it('refuses an expired proof', async () => {
    const flow = await begin();
    // `expiresAt` is immutable through the model, so age the stored row directly.
    await db.models.DiscordProof.collection.updateOne(
      {},
      { $set: { expiresAt: new Date(Date.now() - 1000) } },
    );
    expect(await finish(flow)).toEqual({ ok: false, error: { code: 'invalid_state' } });
    expect(f.fetch).not.toHaveBeenCalled();
    expect(await active()).toBe(0);
  });

  it('consumes the state when Discord reports access_denied without a code', async () => {
    const flow = await begin();
    expect(await finish(flow, { code: '' })).toEqual({ ok: false, error: { code: 'denied' } });
    expect(await finish(flow)).toEqual({ ok: false, error: { code: 'invalid_state' } });
    expect(f.fetch).not.toHaveBeenCalled();
    expect((await f.row())?.state).toBe('accepted');
  });

  it('red team: losing agent access between accept and callback leaves the consent inactive', async () => {
    const flow = await begin();
    f.state.canUse = false;
    expect(await finish(flow)).toEqual({ ok: false, error: { code: 'unavailable' } });
    expect((await f.row())?.state).toBe('accepted');
    expect(await active()).toBe(0);
  });

  it('is unavailable when the application credentials are gone', async () => {
    const flow = await begin();
    await f.scoped(() => db.models.DiscordApplication.deleteMany({}));
    expect(await finish(flow)).toEqual({ ok: false, error: { code: 'unavailable' } });
    expect(f.fetch).not.toHaveBeenCalled();
    expect(await active()).toBe(0);
  });

  it('refuses to start or finish while Discord is disabled', async () => {
    const flow = await begin();
    f.state.enabled = false;
    expect(await finish(flow)).toEqual({ ok: false, error: { code: 'not_configured' } });
    expect(f.fetch).not.toHaveBeenCalled();
  });
});
