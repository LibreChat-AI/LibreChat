import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import type { SlackWorkspaceStorage } from './slackWorkspace';
import {
  SLACK_APP_OWNER_PARTITION,
  createSlackWorkspaceModel,
  createSlackInstallModel,
  createSlackInstallGenerationModel,
} from '~/models/slackWorkspace';
import { migrateSlackWorkspaceAppIndex } from '~/migrations/slackWorkspaceIndexes';
import { createChannelIdentityModel } from '~/models/channelIdentity';
import { tenantStorage, runAsSystem } from '~/config/tenantContext';
import { eraseChannelPersistenceForUser } from './channelErasure';
import { createChannelIdentityStorage } from './channelIdentity';
import { createSlackWorkspaceStorage } from './slackWorkspace';
import { createAgentChannelModel } from '~/models/channel';
import { closeResponseScopes } from './responseScope';
import { eraseLateConnections } from './channelLate';
import { hideClashingFields } from './test-helpers';

jest.mock('~/config/winston', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

describe('organization-owned Slack workspaces', () => {
  const db = new mongoose.Mongoose();
  let mongo: MongoMemoryReplSet;
  let store: SlackWorkspaceStorage;
  const userId = '000000000000000000000001';
  const scopes = ['app_mentions:read', 'chat:write'];
  const scoped = <T>(id: string | undefined, task: () => Promise<T>) =>
    tenantStorage.run({ tenantId: id }, task);
  const start = (hash: string, extra = {}) =>
    store.startInstall({
      stateHash: hash,
      userId,
      appId: 'A123',
      clientId: '123.456',
      expiresAt: new Date(Date.now() + 60_000),
      ...extra,
    });
  const finish = async (
    hash: string,
    teamId = 'T123',
    encryptedBotToken = 'ciphertext-not-plaintext',
    appId = 'A123',
  ) => {
    const claim = await store.claimInstall(hash, userId, new Date());
    if (!claim) return { ok: false, code: 'invalid_install' } as const;
    return store.completeInstall(
      hash,
      claim.callbackId,
      {
        appId,
        teamId,
        teamName: 'Sandbox',
        botUserId: 'U123',
        scopes,
        encryptedBotToken,
      },
      new Date(),
    );
  };

  beforeAll(async () => {
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await db.connect(mongo.getUri(), {
      readPreference: 'secondaryPreferred',
      monitorCommands: true,
    });
    store = createSlackWorkspaceStorage(db);
  }, 60000);
  afterAll(async () => {
    await db.disconnect();
    await mongo?.stop();
  });
  beforeEach(async () => {
    await runAsSystem(async () => {
      for (const model of Object.values(db.models)) await model.deleteMany({});
    });
  });

  it('reads a just-created callback state from primary despite the connection read preference', async () => {
    await scoped('org-a', () => start('primary-callback-state'));
    const modes: string[] = [];
    const collection = createSlackInstallModel(db).collection.collectionName;
    const observe = (event: mongoose.mongo.CommandStartedEvent) => {
      if (event.commandName === 'find' && event.command.find === collection)
        modes.push(event.command.$readPreference?.mode ?? 'primary');
    };
    const client = db.connection.getClient();
    client.on('commandStarted', observe);
    try {
      expect(await store.findInstall('primary-callback-state')).toMatchObject({
        tenantId: 'org-a',
      });
      expect(modes).toEqual(['primary']);
    } finally {
      client.off('commandStarted', observe);
    }
  });

  const appCredentials = {
    appId: 'A123',
    clientId: '123.456',
    encryptedClientSecret: 'encrypted-client-secret',
    encryptedSigningSecret: 'encrypted-signing-secret',
  };

  it('keeps app credentials organization-owned, secret-free in listings and isolated by tenant', async () => {
    await scoped('org-a', async () => {
      expect(await store.configureApp(appCredentials, userId)).toMatchObject({
        appId: 'A123',
        clientId: '123.456',
      });
      expect(await store.app('A123')).toMatchObject(appCredentials);
      expect(JSON.stringify(await store.apps())).not.toContain('encrypted-');
      await closeResponseScopes(db, { userId, tenantId: 'org-a' });
      await eraseChannelPersistenceForUser(db, { userId, tenantId: 'org-a' });
      expect((await store.apps()).apps).toHaveLength(1);
    });
    await scoped('org-b', async () => {
      expect(await store.app('A123')).toBeNull();
      expect((await store.apps()).apps).toEqual([]);
    });
  });

  it('persists display names, supports secret-free edits and clears names on removal', async () => {
    await scoped('org-a', async () => {
      const first = await store.configureApp(
        { ...appCredentials, name: '  Support bot  ' },
        userId,
      );
      expect(first).toMatchObject({ name: 'Support bot' });
      expect((await store.apps()).apps).toEqual([first]);
      await start('before-name-edit');
      const renamed = await store.configureApp(
        { appId: 'A123', clientId: '123.456', name: 'Help desk' },
        userId,
        first!.revision,
      );
      expect(renamed).toMatchObject({ name: 'Help desk' });
      expect(await store.app('A123')).toMatchObject({ ...appCredentials, name: 'Help desk' });
      expect(
        await store.configureApp(
          { appId: 'A123', clientId: '123.456', name: 'stale' },
          userId,
          first!.revision,
        ),
      ).toBeNull();
      expect(await finish('before-name-edit')).toEqual({ ok: false, code: 'stale_install' });
      const preserved = await store.configureApp(
        { appId: 'A123', clientId: '123.456', encryptedSigningSecret: 'new-signing-ciphertext' },
        userId,
        renamed!.revision,
      );
      expect(preserved?.name).toBe('Help desk');
      expect(await store.app('A123')).toMatchObject({
        encryptedClientSecret: appCredentials.encryptedClientSecret,
        encryptedSigningSecret: 'new-signing-ciphertext',
      });
      const cleared = await store.configureApp(
        { appId: 'A123', clientId: '123.456', name: '  ' },
        userId,
        preserved!.revision,
      );
      expect(cleared).not.toHaveProperty('name');
      expect(await store.app('A123')).not.toHaveProperty('name');
      const named = await store.configureApp(
        { appId: 'A123', clientId: '123.456', name: 'Removed bot' },
        userId,
        cleared!.revision,
      );
      expect(await store.removeApp('A123', named!.revision)).toBe('removed');
      const recreated = await store.configureApp(appCredentials, userId);
      expect(recreated).not.toHaveProperty('name');
      expect(await store.app('A123')).not.toHaveProperty('name');
    });
    expect(await scoped('org-b', () => store.apps())).toEqual({ apps: [] });
  });

  it('keeps active workspace authority and its bot token intact when an app is renamed', async () => {
    await scoped('org-a', async () => {
      const app = await store.configureApp(appCredentials, userId);
      await start('active-before-name-edit');
      const installed = await finish('active-before-name-edit');
      if (!installed.ok) throw new Error('Test install failed');
      const before = await store.read(installed.workspace.workspaceId);
      await store.configureApp(
        { appId: 'A123', clientId: '123.456', name: 'Friendly bot' },
        userId,
        app!.revision,
      );
      expect(await store.metadata(installed.workspace.workspaceId)).toEqual({
        ...installed.workspace,
        appName: 'Friendly bot',
      });
      expect((await store.read(installed.workspace.workspaceId))?.encryptedBotToken).toBe(
        before?.encryptedBotToken,
      );
    });
  });

  it('batches current app names only for the authorized workspace page', async () => {
    await scoped('org-a', async () => {
      await store.configureApp({ ...appCredentials, name: 'Support bot' }, userId);
      await store.configureApp({ ...appCredentials, appId: 'A456', name: 'Sales bot' }, userId);
      await start('support-name');
      await finish('support-name');
      await start('sales-name', { appId: 'A456' });
      await finish('sales-name', 'T456', 'sales-token', 'A456');
      const reads: mongoose.mongo.Document[] = [];
      const collection = createSlackInstallGenerationModel(db).collection.collectionName;
      const observe = (event: mongoose.mongo.CommandStartedEvent) => {
        if (event.commandName === 'find' && event.command.find === collection)
          reads.push(event.command);
      };
      const client = db.connection.getClient();
      client.on('commandStarted', observe);
      try {
        const listed = await store.list(undefined, 2);
        expect(listed.workspaces.map((workspace) => workspace.appName).sort()).toEqual([
          'Sales bot',
          'Support bot',
        ]);
        expect(reads).toHaveLength(1);
        expect(reads[0].projection).toEqual({ appId: 1, name: 1, _id: 0 });
        expect(reads[0].filter).toMatchObject({
          tenantId: 'org-a',
          partition: 'org-a',
          appId: { $in: expect.arrayContaining(['A123', 'A456']) },
        });
        expect(JSON.stringify(listed)).not.toMatch(
          /encrypted|clientId|client-secret|signing-secret/,
        );
        reads.length = 0;
        const page = await store.list(undefined, 1);
        expect(reads).toHaveLength(1);
        expect(reads[0].filter.appId.$in).toEqual([page.workspaces[0].appId]);
        reads.length = 0;
        expect((await store.list(undefined, 1, '000000000000000000000002')).workspaces).toEqual([]);
        expect(reads).toHaveLength(0);
      } finally {
        client.off('commandStarted', observe);
      }
    });
  });

  it('reads fresh tenant-local display names without copying them into workspace storage or routing', async () => {
    const installed = await scoped('org-a', async () => {
      await store.configureApp({ ...appCredentials, name: 'Support bot' }, userId);
      await start('named-detail');
      const result = await finish('named-detail');
      if (!result.ok) throw new Error('Test installation failed');
      return result.workspace;
    });
    await scoped('org-b', async () => {
      await store.configureApp({ ...appCredentials, name: 'Other tenant bot' }, userId);
      expect(await store.metadata(installed.workspaceId)).toBeNull();
      expect((await store.list()).workspaces).toEqual([]);
    });
    await scoped('org-a', async () => {
      expect((await store.metadata(installed.workspaceId))?.appName).toBe('Support bot');
      const app = await store.app('A123');
      const renamed = await store.configureApp(
        { appId: 'A123', clientId: '123.456', name: 'Renamed bot' },
        userId,
        app!.revision,
      );
      expect((await store.metadata(installed.workspaceId))?.appName).toBe('Renamed bot');
      expect((await store.list()).workspaces[0].appName).toBe('Renamed bot');
      expect(await store.read(installed.workspaceId)).not.toHaveProperty('appName');
      expect(await store.route('A123', 'T123')).not.toHaveProperty('appName');
      await store.configureApp(
        { appId: 'A123', clientId: '123.456', name: '' },
        userId,
        renamed!.revision,
      );
      expect(await store.metadata(installed.workspaceId)).not.toHaveProperty('appName');
      expect((await store.list()).workspaces[0]).not.toHaveProperty('appName');
    });
  });

  it('requires complete new app credentials and a new secret when the client identity changes', async () => {
    await scoped('org-a', async () => {
      expect(
        await store.configureApp(
          { appId: 'A123', clientId: '123.456', name: 'Incomplete' },
          userId,
        ),
      ).toBeNull();
      expect(await store.app('A123')).toBeNull();
      const saved = await store.configureApp(appCredentials, userId);
      expect(
        await store.configureApp({ appId: 'A123', clientId: '987.654' }, userId, saved!.revision),
      ).toBeNull();
      expect(
        await store.configureApp(
          { appId: 'A123', clientId: '123.456', encryptedSigningSecret: '' },
          userId,
          saved!.revision,
        ),
      ).toBeNull();
      const changed = await store.configureApp(
        { appId: 'A123', clientId: '987.654', encryptedClientSecret: 'new-client-ciphertext' },
        userId,
        saved!.revision,
      );
      expect(changed?.clientId).toBe('987.654');
      expect(await store.app('A123')).toMatchObject({
        encryptedSigningSecret: appCredentials.encryptedSigningSecret,
      });
    });
  });

  it('requires the current app revision and fences a callback when credentials change', async () => {
    await scoped('org-a', async () => {
      const first = await store.configureApp(appCredentials, userId);
      expect(first).not.toBeNull();
      await start('before-app-update');
      expect(await store.configureApp(appCredentials, userId)).toBeNull();
      expect(await store.configureApp(appCredentials, userId, 'stale')).toBeNull();
      const next = await store.configureApp(
        { ...appCredentials, encryptedClientSecret: 'replacement-ciphertext' },
        userId,
        first!.revision,
      );
      expect(next?.revision).not.toBe(first!.revision);
      expect(await finish('before-app-update')).toEqual({ ok: false, code: 'stale_install' });
    });
  });

  it('tries an app whose secret was just saved first, however long ago it was added', async () => {
    await scoped('org-a', async () => {
      await store.configureApp(appCredentials, userId);
      for (let index = 0; index < 100; index++)
        await store.configureApp({ ...appCredentials, appId: `A9${index}` }, userId);
      await store.configureApp(
        { ...appCredentials, encryptedSigningSecret: 'replaced' },
        userId,
        (await store.app('A123'))!.revision,
      );
      const tried = await store.signingSecrets();
      expect(tried).toHaveLength(100);
      expect(tried[0].appId).toBe('A123');
    });
  });

  it('does not remove credentials while workspaces use the app, then erases both secrets', async () => {
    await scoped('org-a', async () => {
      await store.configureApp(appCredentials, userId);
      await start('active-workspace');
      const installed = await finish('active-workspace');
      expect(installed.ok).toBe(true);
      const current = await store.app('A123');
      expect(await store.removeApp('A123', current!.revision)).toBe('workspace_in_use');
      if (!installed.ok) throw new Error('Test install failed');
      await store.disconnect(installed.workspace.workspaceId);
      const disconnected = await store.app('A123');
      expect(await store.removeApp('A123', disconnected!.revision)).toBe('removed');
      expect(await store.app('A123')).toBeNull();
      expect((await store.apps()).apps).toEqual([]);
      expect((await store.list()).workspaces).toEqual([]);
      expect(await store.read(installed.workspace.workspaceId)).toMatchObject({
        status: 'disconnected',
        removedAt: expect.any(Date),
      });
    });
  });

  it('removes only a current disconnected workspace and preserves installation fences', async () => {
    await scoped('org-a', () => start('original'));
    const installed = await scoped('org-a', () => finish('original'));
    if (!installed.ok) throw new Error('Test install failed');
    const { workspaceId, revision } = installed.workspace;
    expect(await scoped('org-a', () => store.remove(workspaceId, revision))).toBe(false);
    await scoped('org-a', () => start('delayed-before-disconnect'));
    await scoped('org-a', () => store.disconnect(workspaceId, revision));
    const retired = await scoped('org-a', () => store.read(workspaceId));
    expect(retired?.encryptedBotToken).toBeUndefined();
    expect(await scoped('org-b', () => store.remove(workspaceId, retired!.revision))).toBe(false);
    expect(await scoped('org-a', () => store.remove(workspaceId, revision))).toBe(false);
    expect(await scoped('org-a', () => store.remove(workspaceId, retired!.revision))).toBe(true);
    expect((await scoped('org-a', () => store.list())).workspaces).toEqual([]);
    expect(await scoped('org-a', () => store.read(workspaceId))).toMatchObject({
      status: 'disconnected',
      removedAt: expect.any(Date),
    });
    expect(await scoped('org-a', () => finish('delayed-before-disconnect'))).toEqual({
      ok: false,
      code: 'stale_install',
    });
    await scoped('org-a', () => start('fresh-install'));
    const fresh = await scoped('org-a', () => finish('fresh-install'));
    if (!fresh.ok) throw new Error('Fresh install failed');
    expect(fresh.workspace.workspaceId).not.toBe(workspaceId);
    expect((await scoped('org-a', () => store.list())).workspaces).toEqual([fresh.workspace]);
    expect(await scoped('org-a', () => store.remove(workspaceId, retired!.revision))).toBe(false);
  });

  it('allows only one concurrent update of the same organization app revision', async () => {
    await scoped('org-a', async () => {
      const current = await store.configureApp(appCredentials, userId);
      const changes = await Promise.all([
        store.configureApp(
          { ...appCredentials, encryptedClientSecret: 'first' },
          userId,
          current!.revision,
        ),
        store.configureApp(
          { ...appCredentials, encryptedClientSecret: 'second' },
          userId,
          current!.revision,
        ),
      ]);
      expect(changes.filter(Boolean)).toHaveLength(1);
    });
  });

  it('supports separate apps without tying their workspaces to the installing user', async () => {
    await scoped('org-a', async () => {
      await start('state-a');
      await start('state-b', { appId: 'A456' });
      expect((await finish('state-a', 'T1')).ok).toBe(true);
      expect((await finish('state-b', 'T2', 'second-app-ciphertext', 'A456')).ok).toBe(true);
      await closeResponseScopes(db, { userId, tenantId: 'org-a' });
      await eraseChannelPersistenceForUser(db, { userId, tenantId: 'org-a' });
      const page = await store.list(undefined, 1);
      expect(page.workspaces).toHaveLength(1);
      expect(page.next).toBeDefined();
      expect((await store.list(page.next, 1)).workspaces).toHaveLength(1);
      expect(JSON.stringify(await store.list())).not.toContain('ciphertext');
      expect(JSON.stringify(await store.list())).not.toContain(userId);
    });
    expect((await scoped('org-b', () => store.list())).workspaces).toEqual([]);
  });

  it('consumes a flow once and never permits another tenant to complete it', async () => {
    await scoped('org-a', () => start('one-use'));
    expect(await scoped('org-b', () => finish('one-use'))).toEqual({
      ok: false,
      code: 'invalid_install',
    });
    expect((await scoped('org-a', () => finish('one-use'))).ok).toBe(true);
    expect(await scoped('org-a', () => finish('one-use'))).toEqual({
      ok: false,
      code: 'invalid_install',
    });
  });

  it('requires an exclusive callback claim and does not let a wrong claim consume it', async () => {
    await scoped('org-a', async () => {
      await start('exclusive');
      const claims = await Promise.all([
        store.claimInstall('exclusive', userId, new Date()),
        store.claimInstall('exclusive', userId, new Date()),
      ]);
      expect(claims.filter(Boolean)).toHaveLength(1);
      const claimed = claims.find((claim) => claim !== null)!;
      const grant = {
        appId: 'A123',
        teamId: 'T123',
        teamName: 'Sandbox',
        botUserId: 'U123',
        scopes,
        encryptedBotToken: 'ciphertext',
      };
      expect(await store.completeInstall('exclusive', '', grant, new Date())).toEqual({
        ok: false,
        code: 'invalid_install',
      });
      expect(await store.completeInstall('exclusive', 'wrong-claim', grant, new Date())).toEqual({
        ok: false,
        code: 'invalid_install',
      });
      await store.retireInstall('exclusive', 'wrong-claim');
      expect(
        (await store.completeInstall('exclusive', claimed.callbackId, grant, new Date())).ok,
      ).toBe(true);
      await start('cancel-claimed');
      const cancelled = await store.claimInstall('cancel-claimed', userId, new Date());
      await store.cancelInstall('cancel-claimed', userId);
      expect(
        await store.completeInstall('cancel-claimed', cancelled!.callbackId, grant, new Date()),
      ).toEqual({ ok: false, code: 'invalid_install' });
    });
  });

  it('does not trust delayed TTL deletion to reject expired flows', async () => {
    await scoped('org-a', () => start('expired', { expiresAt: new Date(0) }));
    expect(await scoped('org-a', () => finish('expired'))).toEqual({
      ok: false,
      code: 'invalid_install',
    });
    expect((await scoped('org-a', () => store.list())).workspaces).toEqual([]);
  });

  it('has one active tenant owner, and permits an explicit disconnect before transfer', async () => {
    await scoped('org-a', async () => {
      await start('first');
      expect((await finish('first')).ok).toBe(true);
    });
    await scoped('org-b', async () => {
      await start('conflict');
      expect(await finish('conflict')).toEqual({ ok: false, code: 'workspace_in_use' });
    });
    const [workspace] = (await scoped('org-a', () => store.list())).workspaces;
    expect(await scoped('org-b', () => store.disconnect(workspace.workspaceId))).toBe(false);
    expect(await scoped('org-a', () => store.disconnect(workspace.workspaceId))).toBe(true);
    await scoped('org-b', async () => {
      await start('transfer');
      const installed = await finish('transfer');
      expect(installed.ok).toBe(true);
      if (installed.ok) expect(installed.workspace.workspaceId).not.toBe(workspace.workspaceId);
    });
    expect(await scoped('org-a', () => store.read(workspace.workspaceId))).toBeNull();
  });

  it('allows multiple active workspaces for one app within the same tenant, and enforces single-tenant ownership across tenants', async () => {
    await scoped('org-a', async () => {
      await start('same-tenant-first');
      const first = await finish('same-tenant-first', 'TFIRST');
      expect(first.ok).toBe(true);
      expect(await store.appInUse('A123')).toBe(false);
      await start('same-tenant-second');
      const second = await finish('same-tenant-second', 'TSECOND', 'second-ciphertext');
      expect(second.ok).toBe(true);
      expect((await store.list()).workspaces).toHaveLength(2);
    });
    expect(await scoped('org-b', () => store.appInUse('A123'))).toBe(true);
    await scoped('org-b', async () => {
      await start('foreign-third');
      expect(await finish('foreign-third', 'TTHIRD')).toEqual({
        ok: false,
        code: 'workspace_in_use',
      });
    });
    const own = (await scoped('org-a', () => store.list())).workspaces;
    await scoped('org-a', () => store.disconnect(own[0].workspaceId));
    expect(await scoped('org-b', () => store.appInUse('A123'))).toBe(true);
    await scoped('org-a', () => store.disconnect(own[1].workspaceId));
    expect(await scoped('org-b', () => store.appInUse('A123'))).toBe(false);
    await scoped('org-b', async () => {
      await start('foreign-after-disconnect');
      expect((await finish('foreign-after-disconnect', 'TTHIRD')).ok).toBe(true);
    });
  });

  it('allows one active tenant owner per app across concurrent cross-tenant callbacks', async () => {
    await Promise.all([
      scoped('org-a', () => start('single-app-first')),
      scoped('org-b', () => start('single-app-second')),
    ]);
    const outcomes = await Promise.all([
      scoped('org-a', () => finish('single-app-first', 'TFIRST')),
      scoped('org-b', () => finish('single-app-second', 'TSECOND')),
    ]);
    expect(outcomes.filter((result) => result.ok)).toHaveLength(1);
    expect(outcomes.find((result) => !result.ok)).toEqual({
      ok: false,
      code: 'workspace_in_use',
    });
    const active = await runAsSystem(() =>
      createSlackWorkspaceModel(db).find({ appId: 'A123', status: 'active' }).lean(),
    );
    expect(active).toHaveLength(1);
    const winner = active[0].tenantId!;
    const loser = winner === 'org-a' ? 'org-b' : 'org-a';
    expect(await scoped(winner, () => store.appInUse('A123'))).toBe(false);
    expect(await scoped(loser, () => store.appInUse('A123'))).toBe(true);
  });

  it('keeps legacy slack_active_app intact until migrated, rejects team swaps on reconnect, and unlocks multi-workspace after migration', async () => {
    const model = createSlackWorkspaceModel(db);
    // Simulate a database upgraded from the legacy 1-workspace-per-app unique index.
    await model.collection.createIndex(
      { appId: 1 },
      { unique: true, partialFilterExpression: { status: 'active' }, name: 'slack_active_app' },
    );
    const freshStore = createSlackWorkspaceStorage(db);
    await scoped('org-a', async () => {
      await freshStore.startInstall({
        stateHash: 'legacy-first',
        userId: '000000000000000000000001',
        appId: 'A123',
        clientId: '123.456',
        expiresAt: new Date(Date.now() + 60_000),
      });
      const claim1 = await freshStore.claimInstall(
        'legacy-first',
        '000000000000000000000001',
        new Date(),
      );
      const first = await freshStore.completeInstall(
        'legacy-first',
        claim1!.callbackId,
        {
          appId: 'A123',
          teamId: 'TFIRST',
          teamName: 'First',
          botUserId: 'U1',
          scopes: ['chat:write'],
          encryptedBotToken: 'enc-1',
        },
        new Date(),
      );
      if (!first.ok) throw new Error('Test install failed');
      expect(await model.collection.indexExists('slack_active_app')).toBe(true);
      await freshStore.startInstall({
        stateHash: 'reconnect-wrong-team',
        userId: '000000000000000000000001',
        appId: 'A123',
        clientId: '123.456',
        expiresAt: new Date(Date.now() + 60_000),
        workspaceId: first.workspace.workspaceId,
        workspaceRevision: first.workspace.revision,
      });
      const claimSwap = await freshStore.claimInstall(
        'reconnect-wrong-team',
        '000000000000000000000001',
        new Date(),
      );
      expect(
        await freshStore.completeInstall(
          'reconnect-wrong-team',
          claimSwap!.callbackId,
          {
            appId: 'A123',
            teamId: 'TSECOND',
            teamName: 'Second',
            botUserId: 'U2',
            scopes: ['chat:write'],
            encryptedBotToken: 'enc-2',
          },
          new Date(),
        ),
      ).toEqual({ ok: false, code: 'workspace_changed' });
      await start('same-team-refresh');
      const refreshed = await finish('same-team-refresh', 'TFIRST', 'refreshed-ciphertext');
      expect(refreshed.ok).toBe(true);
      expect((await store.read(first.workspace.workspaceId))?.encryptedBotToken).toBe(
        'refreshed-ciphertext',
      );
      // Before migration, a second workspace for the same tenant fails closed without disturbing the first.
      const refused = { ok: false, code: 'workspace_in_use' };
      await start('second-before-migration');
      expect(await finish('second-before-migration', 'TSECOND', 'second-ciphertext')).toEqual(
        refused,
      );
      // The same where the server names only the index.
      await start('second-by-name');
      const show = hideClashingFields(db);
      expect(await finish('second-by-name', 'TSECOND', 'second-ciphertext').finally(show)).toEqual(
        refused,
      );
      expect((await store.list()).workspaces).toHaveLength(1);
    });
    await migrateSlackWorkspaceAppIndex(db.connection);
    expect(await model.collection.indexExists('slack_active_app')).toBe(false);
    await scoped('org-a', async () => {
      await start('second-after-migration');
      const second = await finish('second-after-migration', 'TSECOND', 'second-ciphertext');
      expect(second.ok).toBe(true);
      const workspaces = (await store.list()).workspaces;
      expect(workspaces).toHaveLength(2);
      expect(workspaces.every((workspace) => workspace.status === 'active')).toBe(true);
    });
  });

  it('fences older-release writers from another tenant during mixed-version activation', async () => {
    const workspaces = createSlackWorkspaceModel(db);
    const generations = createSlackInstallGenerationModel(db);
    const foreignFlow = await scoped('org-b', () => start('older-writer-flow'));
    // Simulate an older-release replica that already passed its active-workspace check and wrote
    // a disconnected claim row before pausing ahead of its final activation update.
    await runAsSystem(async () => {
      await workspaces.create({
        tenantId: 'org-b',
        workspaceId: 'ws-older-claim',
        appId: 'A123',
        teamId: 'TFOREIGN',
        teamName: 'Foreign',
        botUserId: 'UFOREIGN',
        scopes,
        status: 'disconnected',
        revision: 'older-claim-rev',
        installOrder: foreignFlow.installOrder,
        managers: { revision: 'older-claim-rev', userIds: [] },
        unchecked: true,
      });
    });
    await scoped('org-a', async () => {
      await start('new-writer-flow');
      expect((await finish('new-writer-flow', 'TOWN')).ok).toBe(true);
    });
    await runAsSystem(async () => {
      const foreignGen = await generations.findOne({ partition: 'org-b', appId: 'A123' }).lean();
      expect(foreignGen?.revision).not.toBe(foreignFlow.generation);
      const olderAttempt = await workspaces.findOneAndUpdate(
        {
          appId: 'A123',
          teamId: 'TFOREIGN',
          workspaceId: 'ws-older-claim',
          revision: 'older-claim-rev',
          status: 'disconnected',
        },
        { $set: { status: 'active', encryptedBotToken: 'stale-token' } },
      );
      expect(olderAttempt).toBeNull();
      const active = await workspaces.find({ appId: 'A123', status: 'active' }).lean();
      expect(active).toHaveLength(1);
      expect(active[0].tenantId).toBe('org-a');
    });
  });

  it('permits different apps in the same workspace', async () => {
    await scoped('org-a', async () => {
      await start('first-app');
      expect((await finish('first-app')).ok).toBe(true);
      await start('second-app', { appId: 'A456' });
      expect((await finish('second-app', 'T123', 'second-app-ciphertext', 'A456')).ok).toBe(true);
      expect((await store.list()).workspaces).toHaveLength(2);
    });
  });

  it('disconnect removes stored credentials and fences every older pending callback', async () => {
    await scoped('org-a', async () => {
      await start('initial');
      await finish('initial');
      const [workspace] = (await store.list()).workspaces;
      await start('late');
      await store.disconnect(workspace.workspaceId);
      expect((await store.read(workspace.workspaceId))?.encryptedBotToken).toBeUndefined();
      expect(await finish('late')).toEqual({ ok: false, code: 'stale_install' });
      expect(await store.route('A123', 'T123')).toBeNull();
      await start('fresh');
      expect((await finish('fresh')).ok).toBe(true);
    });
  });

  it('reconnect keeps when Slack last reached the bot and accepted its answer', async () => {
    await scoped('org-a', async () => {
      await start('initial');
      await finish('initial');
      const [first] = (await store.list()).workspaces;
      const at = new Date('2026-12-28T04:00:00.000Z');
      await store.markEvent(first.workspaceId, at, 60_000);
      await store.markAnswer(first.workspaceId, at, 60_000);
      const kept = { lastEventAt: at.toISOString(), lastAnswerAt: at.toISOString() };
      const reconnect = async (hash: string) => {
        const [current] = (await store.list()).workspaces;
        await start(hash, {
          workspaceId: current.workspaceId,
          workspaceRevision: current.revision,
        });
        expect((await finish(hash)).ok).toBe(true);
        return (await store.list()).workspaces[0];
      };
      expect(await reconnect('while-connected')).toMatchObject(kept);
      await store.disconnect(first.workspaceId);
      expect(await reconnect('after-disconnect')).toMatchObject({ status: 'active', ...kept });
    });
  });

  it('reconnect cannot silently attach a different workspace', async () => {
    await scoped('org-a', async () => {
      await start('initial');
      await finish('initial');
      const [workspace] = (await store.list()).workspaces;
      await start('reconnect', {
        workspaceId: workspace.workspaceId,
        workspaceRevision: workspace.revision,
      });
      expect(await finish('reconnect', 'T-other')).toEqual({
        ok: false,
        code: 'workspace_changed',
      });
      expect((await store.list()).workspaces).toHaveLength(1);
    });
  });

  it('a delayed older installation cannot overwrite a newer credential', async () => {
    await scoped('org-a', async () => {
      await start('older');
      await start('newer');
      expect((await finish('newer')).ok).toBe(true);
      expect(await finish('older')).toEqual({ ok: false, code: 'stale_install' });
    });
  });

  it.each([
    ['', false],
    [' where the server names only the index', true],
  ])(
    'concurrent initial attempts and callbacks preserve the newer credential%s',
    async (_engine, hidden) => {
      await scoped('org-a', async () => {
        const attempts = await Promise.all([start('concurrent-a'), start('concurrent-b')]);
        const [older, newer] = attempts.sort((a, b) => a.installOrder - b.installOrder);
        const show = hidden ? hideClashingFields(db) : undefined;
        const outcomes = await Promise.all([
          finish(older.stateHash, 'T123', 'older-ciphertext'),
          finish(newer.stateHash, 'T123', 'newer-ciphertext'),
        ]).finally(show);
        expect(outcomes[1].ok).toBe(true);
        const [workspace] = (await store.list()).workspaces;
        expect((await store.read(workspace.workspaceId))?.encryptedBotToken).toBe(
          'newer-ciphertext',
        );
      });
    },
  );

  it('disconnect racing a callback leaves no active installation or stored credential', async () => {
    await scoped('org-a', async () => {
      await start('initial');
      await finish('initial');
      const [workspace] = (await store.list()).workspaces;
      await start('racing');
      await Promise.all([finish('racing'), store.disconnect(workspace.workspaceId)]);
      expect(await store.route('A123', 'T123')).toBeNull();
      expect((await store.read(workspace.workspaceId))?.encryptedBotToken).toBeUndefined();
    });
  });

  it('only the initiating user can cancel an attempt and a late callback cannot complete it', async () => {
    await scoped('org-a', async () => {
      await start('cancelled');
      await store.cancelInstall('cancelled', 'some-other-user');
      expect(await store.findInstall('cancelled')).not.toBeNull();
      await store.cancelInstall('cancelled', userId);
      expect(await finish('cancelled')).toEqual({ ok: false, code: 'invalid_install' });
    });
  });

  it('default-tenant reads never enumerate tenant-owned connections or credentials', async () => {
    await scoped('org-a', async () => {
      await start('org');
      await finish('org');
    });
    expect((await scoped(undefined, () => store.list())).workspaces).toEqual([]);
    const route = await store.route('A123', 'T123');
    expect(route?.tenantId).toBe('org-a');
    expect(route).not.toHaveProperty('encryptedBotToken');
    const raw = await runAsSystem(async () => createSlackWorkspaceModel(db).findOne({}).lean());
    expect(raw).not.toHaveProperty('encryptedBotToken');
  });

  it('preserves live owner claims during cleanup and sweeps expired abandoned claims', async () => {
    const generations = createSlackInstallGenerationModel(db);
    await runAsSystem(async () => {
      await generations.create({
        partition: SLACK_APP_OWNER_PARTITION,
        appId: 'A123',
        ownerTenant: 'org-a',
        revision: 'live-rev',
        writes: 1,
        unchecked: true,
        claimExpiresAt: new Date(Date.now() + 30_000),
      });
      expect(await eraseLateConnections(db, 10)).toBe(false);
      expect(
        await generations.findOne({ partition: SLACK_APP_OWNER_PARTITION, appId: 'A123' }).lean(),
      ).toMatchObject({ ownerTenant: 'org-a', revision: 'live-rev', unchecked: true });
    });
    expect(await scoped('org-b', () => store.appInUse('A123'))).toBe(true);
    await runAsSystem(async () => {
      await generations.updateOne(
        { partition: SLACK_APP_OWNER_PARTITION, appId: 'A123' },
        { $set: { claimExpiresAt: new Date(Date.now() - 1000) } },
      );
      expect(await eraseLateConnections(db, 10)).toBe(false);
      expect(
        await generations.findOne({ partition: SLACK_APP_OWNER_PARTITION, appId: 'A123' }).lean(),
      ).toBeNull();
    });
    expect(await scoped('org-b', () => store.appInUse('A123'))).toBe(false);
    await scoped('org-b', async () => {
      await start('after-expired-claim');
      expect((await finish('after-expired-claim', 'TSECOND')).ok).toBe(true);
    });
  });

  describe('Slack account links', () => {
    type Seed = {
      name: string;
      state?: 'pending' | 'accepted' | 'active';
      tenantId?: string;
      teamId?: string;
      appId?: string;
      channelId?: string;
      provider?: 'discord';
    };
    const seed = (rows: Seed[]) =>
      runAsSystem(() =>
        createChannelIdentityModel(db).collection.insertMany(
          rows.map(
            ({ name, state = 'active', tenantId = 'org-a', provider, channelId, ...actor }) => {
              const { teamId = 'T123', appId = 'A123' } = actor;
              return {
                tenantId,
                linkId: name,
                revision: `revision-${name}`,
                state,
                ticketHash: `ticket-${name}`,
                ...(channelId ? {} : { scope: 'workspace' }),
                identity: {
                  tenantId,
                  teamId,
                  appId,
                  channelId: channelId ?? `workspace:${teamId}:${appId}`,
                  externalUserId: `U-${name}`,
                  ...(provider ? { provider } : {}),
                },
              };
            },
          ),
        ),
      );
    const agentConnection = (channelId: string, workspaceId?: string) =>
      runAsSystem(() =>
        createAgentChannelModel(db).collection.insertOne({
          channelId,
          tenantId: 'org-a',
          type: 'slack',
          ...(workspaceId ? { workspaceId } : {}),
        }),
      );
    const ended = async () =>
      (
        await runAsSystem(async () =>
          createChannelIdentityModel(db).find({ state: 'revoked' }).lean(),
        )
      )
        .map((row) => row.linkId)
        .sort();
    const revive = () =>
      runAsSystem(async () => {
        await createChannelIdentityModel(db).updateMany({}, { $set: { state: 'active' } });
      });
    const connected = async (hash: string) => {
      await start(hash);
      const result = await finish(hash);
      if (!result.ok) throw new Error(result.code);
      return result.workspace;
    };

    it('end with the workspace they were made in, and only those', () =>
      scoped('org-a', async () => {
        const workspace = await connected('first');
        await agentConnection('through-workspace', workspace.workspaceId);
        await agentConnection('own-slack-app');
        await seed([
          { name: 'linked' },
          { name: 'pending', state: 'pending' },
          { name: 'accepted', state: 'accepted' },
          { name: 'per-agent', channelId: 'through-workspace' },
          { name: 'own-app', channelId: 'own-slack-app' },
          { name: 'other-team', teamId: 'T999' },
          { name: 'other-app', appId: 'A999' },
          { name: 'other-tenant', tenantId: 'org-b' },
          { name: 'discord', provider: 'discord' },
        ]);
        expect(await store.disconnect(workspace.workspaceId)).toBe(true);
        expect(await ended()).toEqual(['accepted', 'linked', 'pending', 'per-agent']);
      }));

    it.each(['disconnected', 'removed'])(
      'do not come back when a %s workspace is connected again',
      (status) =>
        scoped('org-a', async () => {
          const workspace = await connected('first');
          await agentConnection('through-workspace', workspace.workspaceId);
          await seed([{ name: 'linked' }, { name: 'per-agent', channelId: 'through-workspace' }]);
          await store.disconnect(workspace.workspaceId);
          if (status === 'removed') {
            const current = await store.read(workspace.workspaceId);
            expect(await store.remove(workspace.workspaceId, current!.revision)).toBe(true);
          }
          /* As a server from before the update leaves them. */
          await revive();
          await connected('again');
          expect(await ended()).toEqual(['linked', 'per-agent']);
        }),
    );

    it('end with a removal of the workspace or its app, if a disconnect left them', () =>
      scoped('org-a', async () => {
        await store.configureApp(appCredentials, userId);
        const workspace = await connected('first');
        await seed([{ name: 'linked' }]);
        await store.disconnect(workspace.workspaceId);
        /* As a failed write, or a server from before the update, leaves them. */
        await revive();
        const current = await store.read(workspace.workspaceId);
        await store.remove(workspace.workspaceId, current!.revision);
        expect(await ended()).toEqual(['linked']);
        await revive();
        const app = await store.app('A123');
        expect(await store.removeApp('A123', app!.revision)).toBe('removed');
        expect(await ended()).toEqual(['linked']);
      }));

    it('made after a reconnect stay when the disconnect before it finishes late', () =>
      scoped('org-a', async () => {
        const workspace = await connected('first');
        await seed([{ name: 'linked' }]);
        const identities = createChannelIdentityModel(db);
        const write = identities.updateMany.bind(identities);
        const reconnectFirst = async (...args: Parameters<typeof write>) => {
          await connected('again');
          await seed([{ name: 'relinked' }]);
          await identities.collection.updateOne(
            { linkId: 'relinked' },
            { $set: { revisedAt: new Date() } },
          );
          return write(...args);
        };
        jest
          .spyOn(identities, 'updateMany')
          .mockImplementationOnce(reconnectFirst as unknown as typeof identities.updateMany);
        expect(await store.disconnect(workspace.workspaceId)).toBe(true);
        expect(await ended()).toEqual(['linked']);
      }));

    it('end with their connection although their handle is refreshed while it ends', () =>
      scoped('org-a', async () => {
        const workspace = await connected('first');
        await seed([{ name: 'linked' }]);
        const identities = createChannelIdentityModel(db);
        const write = identities.updateMany.bind(identities);
        const refreshFirst = async (...args: Parameters<typeof write>) => {
          expect(
            await createChannelIdentityStorage(db).updateChannelIdentityHandle({
              tenantId: 'org-a',
              linkId: 'linked',
              revision: 'revision-linked',
              actorHandle: 'ada',
            }),
          ).toBe(true);
          return write(...args);
        };
        jest
          .spyOn(identities, 'updateMany')
          .mockImplementationOnce(refreshFirst as unknown as typeof identities.updateMany);
        expect(await store.disconnect(workspace.workspaceId)).toBe(true);
        expect(await ended()).toEqual(['linked']);
      }));

    it('stay when a workspace is first connected, or connected again while connected', () =>
      scoped('org-a', async () => {
        await seed([{ name: 'linked' }]);
        await connected('first');
        await connected('again');
        expect(await ended()).toEqual([]);
      }));

    it('do not hold up a disconnect, and end at the next connection if they could not before', () =>
      scoped('org-a', async () => {
        const workspace = await connected('first');
        await seed([{ name: 'linked' }]);
        jest
          .spyOn(createChannelIdentityModel(db), 'updateMany')
          .mockRejectedValueOnce(new Error('unavailable'));
        expect(await store.disconnect(workspace.workspaceId)).toBe(true);
        expect((await store.read(workspace.workspaceId))?.status).toBe('disconnected');
        expect(await ended()).toEqual([]);
        await connected('again');
        expect(await ended()).toEqual(['linked']);
      }));

    it('keep a workspace disconnected while earlier ones cannot be ended', () =>
      scoped('org-a', async () => {
        const workspace = await connected('first');
        await store.disconnect(workspace.workspaceId);
        await seed([{ name: 'linked' }]);
        jest
          .spyOn(createChannelIdentityModel(db), 'updateMany')
          .mockRejectedValueOnce(new Error('unavailable'));
        await start('failing');
        await expect(finish('failing')).rejects.toThrow('unavailable');
        expect(await store.route('A123', 'T123')).toBeNull();
        await connected('retry');
        expect(await ended()).toEqual(['linked']);
      }));
  });
});
