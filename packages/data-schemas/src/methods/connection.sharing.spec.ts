import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { PrincipalType, ResourceType } from 'librechat-data-provider';
import type { ConnectionBinding, Connections } from './connection';
import { runAsSystem, tenantStorage } from '~/config/tenantContext';
import { createAclEntryModel } from '~/models/aclEntry';
import { createAclEntryMethods } from './aclEntry';
import { createConnections } from './connection';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const DB_SETUP_TIMEOUT_MS = 60_000;
const OWNER = '64b7f0c2a1b2c3d4e5f60718';

let server: MongoMemoryServer;
let connections: Connections;
let acl: ReturnType<typeof createAclEntryMethods>;

const as = <T>(tenantId: string, fn: () => Promise<T>): Promise<T> =>
  tenantStorage.run({ tenantId }, fn);

const install = (installation: string): ConnectionBinding => ({
  provider: 'github',
  installation,
  account: { id: installation, name: `acct-${installation}` },
  createdBy: OWNER,
});

async function bound(tenantId: string, installation: string) {
  const result = await as(tenantId, async () => connections.bind(install(installation)));
  if (!result.ok) throw new Error(`bind refused: ${result.error.code}`);
  return result.value;
}

const grant = (tenantId: string, resourceId: string, type: PrincipalType, bits: number) =>
  as(tenantId, async () =>
    acl.grantPermission(
      type,
      type === PrincipalType.PUBLIC ? null : OWNER,
      ResourceType.EVENT_CONNECTION,
      resourceId,
      bits,
      OWNER,
      undefined,
      undefined,
      undefined,
      true,
    ),
  );

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createAclEntryModel(mongoose);
}, DB_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
}, DB_SETUP_TIMEOUT_MS);

beforeEach(async () => {
  if (mongoose.models.AgentEventConnection) mongoose.deleteModel('AgentEventConnection');
  connections = createConnections(mongoose);
  acl = createAclEntryMethods(mongoose);
  await runAsSystem(async () => {
    await mongoose.connection.db?.collection('agenteventconnections').deleteMany({});
    await mongoose.connection.db?.collection('aclentries').deleteMany({});
  });
});

describe('connections as shared credentials', () => {
  it('names its ACL resource on every read', async () => {
    const connection = await bound('tenant-a', '1');
    expect(connection.resourceId).toMatch(/^[a-f0-9]{24}$/);
    const listed = await as('tenant-a', () => connections.list());
    expect(listed[0].resourceId).toBe(connection.resourceId);
  });

  it('lists every tenant’s connections never adopted, and no adopted one', async () => {
    const a = await bound('tenant-a', '1');
    const b = await bound('tenant-b', '2');
    expect(await connections.claim(a.resourceId!)).toBe(true);
    await connections.adopted(a.resourceId!);
    expect(await connections.unowned()).toEqual([
      { resourceId: b.resourceId, createdBy: OWNER, tenantId: 'tenant-b' },
    ]);
    expect(await connections.unowned([a.resourceId!])).toEqual([]);
    expect(await connections.unowned([])).toEqual([]);
  });

  it('keeps an adopted connection adopted when its owner entries are all gone', async () => {
    const a = await bound('tenant-a', '1');
    await grant('tenant-a', a.resourceId!, PrincipalType.USER, 15);
    expect(await connections.claim(a.resourceId!)).toBe(true);
    await connections.adopted(a.resourceId!);
    await runAsSystem(async () => mongoose.connection.db?.collection('aclentries').deleteMany({}));
    expect(await connections.unowned()).toEqual([]);
  });

  it('lets one caller claim a connection, and adopts it again once released', async () => {
    const a = await bound('tenant-a', '1');
    const claims = await Promise.all(
      Array.from({ length: 6 }, () => connections.claim(a.resourceId!)),
    );
    expect(claims.filter(Boolean)).toHaveLength(1);
    await connections.release(a.resourceId!);
    expect(await connections.unowned()).toHaveLength(1);
  });

  it('takes over a claim a stopped replica left once its lease lapses', async () => {
    const a = await bound('tenant-a', '1');
    expect(await connections.claim(a.resourceId!)).toBe(true);
    expect(await connections.unowned()).toEqual([]);
    expect(await connections.claim(a.resourceId!)).toBe(false);
    await runAsSystem(async () =>
      mongoose.connection.db
        ?.collection('agenteventconnections')
        .updateOne(
          { _id: new mongoose.Types.ObjectId(a.resourceId) },
          { $set: { adoptingAt: new Date(Date.now() - 6 * 60 * 1000) } },
        ),
    );
    expect(await connections.unowned()).toHaveLength(1);
    expect(await connections.claim(a.resourceId!)).toBe(true);
    await connections.adopted(a.resourceId!);
    expect(await connections.unowned()).toEqual([]);
  });

  it('names the user who owns each connection now, and none where nobody does', async () => {
    const a = await bound('tenant-a', '1');
    const b = await bound('tenant-a', '2');
    await grant('tenant-a', a.resourceId!, PrincipalType.USER, 15);
    await grant('tenant-a', b.resourceId!, PrincipalType.PUBLIC, 1);
    const owners = await as('tenant-a', () => connections.owners([a.resourceId!, b.resourceId!]));
    expect(owners).toEqual(new Map([[a.resourceId, OWNER]]));
  });

  it('writes one ACL entry when several replicas grant the same at once', async () => {
    const a = await bound('tenant-a', '1');
    await Promise.all(
      Array.from({ length: 6 }, () => grant('tenant-a', a.resourceId!, PrincipalType.PUBLIC, 1)),
    );
    await Promise.all(
      Array.from({ length: 6 }, () => grant('tenant-a', a.resourceId!, PrincipalType.USER, 15)),
    );
    const entries = await runAsSystem(async () =>
      mongoose.connection.db
        ?.collection('aclentries')
        .find({ resourceId: new mongoose.Types.ObjectId(a.resourceId) })
        .toArray(),
    );
    expect(entries).toHaveLength(2);
    expect(entries?.every((entry) => entry.tenantId === 'tenant-a')).toBe(true);
  });
});
