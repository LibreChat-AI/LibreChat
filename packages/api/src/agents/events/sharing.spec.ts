import { tenantStorage, getTenantId } from '@librechat/data-schemas';
import {
  ResourceType,
  AccessRoleIds,
  PrincipalType,
  PermissionBits,
} from 'librechat-data-provider';
import type { ConnectionSharingDeps, Unowned } from './sharing';
import { createConnectionSharing } from './sharing';
import { createRunSecrets } from '../host/secret';
import { withRunTicket } from '../host/context';
import { RUN_OWN_PATH } from '../host/own';

const OWNER = '64b7f0c2a1b2c3d4e5f60718';
const OTHER = '64b7f0c2a1b2c3d4e5f60719';
const RESOURCE = '74b7f0c2a1b2c3d4e5f60720';

/** An ACL held in memory: who holds which bits on which connection, by user or for everyone. */
function harness(options: { unowned?: Unowned[]; manager?: boolean; ttl?: number } = {}) {
  const entries: Array<{
    type: PrincipalType;
    id: string | null;
    resource: string;
    bits: number;
    tenant?: string;
  }> = [];
  let unowned = [...(options.unowned ?? [])];
  let clock = 1_000;
  const roles = {
    [AccessRoleIds.EVENT_CONNECTION_OWNER]: { _id: 'owner-role', permBits: 15 },
    [AccessRoleIds.EVENT_CONNECTION_VIEWER]: { _id: 'viewer-role', permBits: 1 },
  } as Record<string, { _id: string; permBits: number }>;
  const deps: ConnectionSharingDeps = {
    findRoleByIdentifier: jest.fn(async (id: string) =>
      roles[id] ? { ...roles[id], resourceType: ResourceType.EVENT_CONNECTION } : null,
    ),
    grantPermission: jest.fn(async (type, id, _resourceType, resource, bits) => {
      const at = entries.findIndex(
        (e) => e.type === type && e.id === id && e.resource === resource,
      );
      const entry = { type, id, resource, bits, tenant: getTenantId() };
      if (at >= 0) entries[at] = entry;
      else entries.push(entry);
      return entry;
    }),
    checkPermission: jest.fn(async ({ userId, resourceId, requiredPermission }) =>
      entries.some(
        (e) =>
          e.resource === resourceId &&
          (e.type === PrincipalType.PUBLIC || e.id === userId) &&
          (e.bits & requiredPermission) === requiredPermission,
      ),
    ),
    hasCapability: jest.fn(async () => options.manager === true),
    permissionsMap: jest.fn(async ({ userId, resourceIds }) => {
      const map = new Map<string, number>();
      for (const id of resourceIds)
        for (const e of entries)
          if (e.resource === id && (e.type === PrincipalType.PUBLIC || e.id === userId))
            map.set(id, (map.get(id) ?? 0) | e.bits);
      return map;
    }),
    names: jest.fn(async () => new Map([[OWNER, 'Owner Name']])),
    unowned: jest.fn(async (ids?: string[]) =>
      ids ? unowned.filter((u) => ids.includes(u.resourceId)) : [...unowned],
    ),
    claim: jest.fn(async (id: string) => {
      const was = unowned.some((u) => u.resourceId === id);
      unowned = unowned.filter((u) => u.resourceId !== id);
      return was;
    }),
    adopted: jest.fn(async () => undefined),
    release: jest.fn(async (id: string) => {
      const was = (options.unowned ?? []).find((u) => u.resourceId === id);
      if (was) unowned.push(was);
    }),
    removeAllPermissions: jest.fn(async ({ resourceId }: { resourceId: string }) => {
      for (let at = entries.length - 1; at >= 0; at--)
        if (entries[at].resource === resourceId) entries.splice(at, 1);
    }),
    owners: jest.fn(async (ids: string[]) => {
      const found = new Map<string, string>();
      for (const e of entries)
        if (
          ids.includes(e.resource) &&
          e.type === PrincipalType.USER &&
          e.bits & PermissionBits.SHARE
        )
          found.set(e.resource, e.id as string);
      return found;
    }),
    ttlSeconds: async () => options.ttl,
    now: () => clock,
  };
  return {
    deps,
    entries,
    sharing: createConnectionSharing(deps),
    tick: (ms: number) => (clock += ms),
    revokePublic: () => {
      const at = entries.findIndex((e) => e.type === PrincipalType.PUBLIC);
      if (at >= 0) entries.splice(at, 1);
    },
    /** Every entry a user holds goes, as deleting the user does. */
    deleteUser: (id: string) => {
      for (let at = entries.length - 1; at >= 0; at--)
        if (entries[at].id === id) entries.splice(at, 1);
    },
  };
}

const user = (id: string) => ({ id, role: 'USER', tenantId: 'tenant-a' });

describe('connection sharing', () => {
  it('adopts an unowned connection: its maker owns it and everyone may use it', async () => {
    const h = harness({ unowned: [{ resourceId: RESOURCE, createdBy: OWNER }] });
    await h.sharing.adopt({ resourceId: RESOURCE });
    expect(h.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: PrincipalType.USER, id: OWNER, bits: 15 }),
        expect.objectContaining({ type: PrincipalType.PUBLIC, id: null, bits: 1 }),
      ]),
    );
    // Every grant asks for one entry per principal, so concurrent adoptions write one each.
    for (const call of (h.deps.grantPermission as jest.Mock).mock.calls) expect(call[9]).toBe(true);
    expect(h.deps.claim).toHaveBeenCalledWith(RESOURCE);
  });

  it('reads activity permissions without reusing an earlier execution allowance', async () => {
    const h = harness({ unowned: [{ resourceId: RESOURCE, createdBy: OWNER }] });
    const connection = { resourceId: RESOURCE, createdBy: OWNER };
    await h.sharing.adopt(connection);
    expect(await h.sharing.usable(connection, user(OTHER))).toBe(true);
    expect(await h.sharing.visible([RESOURCE], user(OTHER))).toEqual(new Set([RESOURCE]));
    h.revokePublic();

    expect(await h.sharing.visible([RESOURCE], user(OTHER))).toEqual(new Set());
    expect(await h.sharing.usable(connection, user(OTHER))).toBe(true);
    expect(h.deps.permissionsMap).toHaveBeenCalledTimes(2);
    expect(h.deps.claim).toHaveBeenCalledTimes(1);
  });

  it('adopts legacy connections in their tenant and checks fresh activity permissions', async () => {
    const personal = '74b7f0c2a1b2c3d4e5f60721';
    const ids = [RESOURCE, personal];
    const h = harness({
      unowned: [
        { resourceId: RESOURCE, createdBy: OWNER, tenantId: 'tenant-a' },
        { resourceId: personal, createdBy: OWNER, tenantId: 'tenant-a', kind: 'github_token' },
      ],
    });

    expect(await h.sharing.visible(ids, user(OTHER))).toEqual(new Set([RESOURCE]));
    expect(await h.sharing.visible(ids, user(OWNER))).toEqual(new Set(ids));
    expect(h.deps.unowned).toHaveBeenCalledTimes(1);
    expect(h.deps.unowned).toHaveBeenCalledWith(ids);
    expect(h.entries.map(({ tenant }) => tenant)).toEqual(['tenant-a', 'tenant-a', 'tenant-a']);
  });

  it('lets only the replica that claims a connection write its grants', async () => {
    const h = harness({ unowned: [{ resourceId: RESOURCE, createdBy: OWNER }] });
    // Two replicas read it as unadopted, then both try.
    const stale = [{ resourceId: RESOURCE, createdBy: OWNER }];
    (h.deps.unowned as jest.Mock).mockResolvedValue(stale);
    expect(await h.sharing.migrate()).toBe(1);
    h.revokePublic();
    expect(await h.sharing.migrate()).toBe(1);
    expect(h.entries.some((e) => e.type === PrincipalType.PUBLIC)).toBe(false);
  });

  it('keeps a connection its tenant shares working once its owner is deleted', async () => {
    const h = harness({ unowned: [{ resourceId: RESOURCE, createdBy: OWNER }] });
    await h.sharing.adopt({ resourceId: RESOURCE });
    h.deleteUser(OWNER);
    expect(h.entries.some((e) => e.id === OWNER)).toBe(false);
    expect(await h.sharing.usable({ resourceId: RESOURCE }, user(OTHER))).toBe(true);
    const [entry] = await h.sharing.describe(
      [{ resourceId: RESOURCE, createdBy: OWNER }],
      user(OTHER),
    );
    expect(entry).toEqual({ resourceId: RESOURCE, permissions: 1 });
  });

  it('never shares a narrowed connection out again once its owner is deleted', async () => {
    const h = harness({ unowned: [{ resourceId: RESOURCE, createdBy: OWNER }] });
    await h.sharing.adopt({ resourceId: RESOURCE });
    h.revokePublic();
    h.deleteUser(OWNER);
    expect(await h.sharing.usable({ resourceId: RESOURCE }, user(OTHER))).toBe(false);
    expect(await h.sharing.migrate()).toBe(0);
    expect(h.entries).toEqual([]);
  });

  it('adopts a new connection without failing what made it, and forgets a removed one', async () => {
    const h = harness({ unowned: [{ resourceId: RESOURCE, createdBy: OWNER }] });
    (h.deps.findRoleByIdentifier as jest.Mock).mockRejectedValueOnce(new Error('db down'));
    await expect(
      h.sharing.welcome({ resourceId: RESOURCE, createdBy: OWNER }),
    ).resolves.toBeUndefined();
    expect(h.entries).toEqual([]);
    // Left unadopted, it is adopted when its use is first asked about.
    expect(await h.sharing.usable({ resourceId: RESOURCE }, user(OTHER))).toBe(true);
    await h.sharing.forget({ resourceId: RESOURCE });
    expect(h.entries).toEqual([]);
    expect(await h.sharing.usable({ resourceId: RESOURCE }, user(OTHER))).toBe(false);
  });

  it('is adopted by the web process when a run is the first to need it', async () => {
    const h = harness({ unowned: [{ resourceId: RESOURCE, createdBy: OWNER }] });
    const ask = jest.fn(async () => {
      h.entries.push({ type: PrincipalType.PUBLIC, id: null, resource: RESOURCE, bits: 1 });
      return {};
    });
    const usable = await withRunTicket(
      'ticket',
      () => h.sharing.usable({ resourceId: RESOURCE }, user(OTHER)),
      { secrets: createRunSecrets(ask) },
    );
    expect(usable).toBe(true);
    const question = { type: ResourceType.EVENT_CONNECTION, id: RESOURCE };
    expect(ask).toHaveBeenCalledWith(RUN_OWN_PATH, question);
    expect(h.deps.claim).not.toHaveBeenCalled();
    expect(h.deps.grantPermission).not.toHaveBeenCalled();
  });

  it('leaves an owned connection as its owner shared it', async () => {
    const h = harness();
    await h.sharing.adopt({ resourceId: RESOURCE });
    expect(h.deps.grantPermission).not.toHaveBeenCalled();
  });

  it("shares someone's own token connection with nobody but its owner, at start or migration", async () => {
    const item = { resourceId: RESOURCE, createdBy: OWNER, kind: 'github_token' as const };
    const h = harness({ unowned: [item] });
    await h.sharing.adopt(item);
    expect(h.entries).toEqual([
      expect.objectContaining({ type: PrincipalType.USER, id: OWNER, bits: 15 }),
    ]);
  });

  it('gives no owner to a connection made by something that is not a user', async () => {
    const h = harness({ unowned: [{ resourceId: RESOURCE, createdBy: 'system' }] });
    await h.sharing.adopt({ resourceId: RESOURCE });
    expect(h.entries).toEqual([expect.objectContaining({ type: PrincipalType.PUBLIC })]);
  });

  it('migrates every unowned connection, writing each grant in its own tenant', async () => {
    const h = harness({
      unowned: [
        { resourceId: RESOURCE, createdBy: OWNER, tenantId: 'tenant-a' },
        { resourceId: '74b7f0c2a1b2c3d4e5f60721', createdBy: OWNER, tenantId: 'tenant-b' },
      ],
    });
    expect(await h.sharing.migrate()).toBe(2);
    expect(new Set(h.entries.map((e) => `${e.resource}:${e.tenant}`))).toEqual(
      new Set([`${RESOURCE}:tenant-a`, '74b7f0c2a1b2c3d4e5f60721:tenant-b']),
    );
    expect(await h.sharing.migrate()).toBe(0);
  });

  it('lets a user use a connection shared with them, and refuses one that is not', async () => {
    const h = harness({ unowned: [{ resourceId: RESOURCE, createdBy: OWNER }] });
    await h.sharing.adopt({ resourceId: RESOURCE });
    h.revokePublic();
    expect(await h.sharing.usable({ resourceId: RESOURCE }, user(OWNER))).toBe(true);
    expect(await h.sharing.usable({ resourceId: RESOURCE }, user(OTHER))).toBe(false);
    // Asked again, a user it is not shared with is still refused: a no is never held.
    expect(await h.sharing.usable({ resourceId: RESOURCE }, user(OTHER))).toBe(false);
  });

  it('lets whoever manages events use every connection', async () => {
    const h = harness({ manager: true });
    expect(await h.sharing.usable({ resourceId: RESOURCE }, user(OTHER))).toBe(true);
    expect(h.deps.checkPermission).not.toHaveBeenCalled();
  });

  it('reuses only a yes, so a share taken back stops use once the window passes', async () => {
    const h = harness({ unowned: [{ resourceId: RESOURCE, createdBy: OWNER }], ttl: 60 });
    await h.sharing.adopt({ resourceId: RESOURCE });
    expect(await h.sharing.usable({ resourceId: RESOURCE }, user(OTHER))).toBe(true);
    h.revokePublic();
    expect(await h.sharing.usable({ resourceId: RESOURCE }, user(OTHER))).toBe(true);
    h.tick(60_001);
    expect(await h.sharing.usable({ resourceId: RESOURCE }, user(OTHER))).toBe(false);
    // A no is never reused: sharing it again is seen on the next ask.
    await h.deps.grantPermission(
      PrincipalType.USER,
      OTHER,
      ResourceType.EVENT_CONNECTION,
      RESOURCE,
      1,
    );
    expect(await h.sharing.usable({ resourceId: RESOURCE }, user(OTHER))).toBe(true);
  });

  it('asks every time with a window of 0', async () => {
    const h = harness({ unowned: [{ resourceId: RESOURCE, createdBy: OWNER }], ttl: 0 });
    await h.sharing.adopt({ resourceId: RESOURCE });
    await h.sharing.usable({ resourceId: RESOURCE }, user(OTHER));
    await h.sharing.usable({ resourceId: RESOURCE }, user(OTHER));
    expect(h.deps.checkPermission).toHaveBeenCalledTimes(2);
  });

  it('adopts a connection an earlier release bound before refusing it', async () => {
    const h = harness({ unowned: [{ resourceId: RESOURCE, createdBy: OWNER }] });
    expect(await h.sharing.usable({ resourceId: RESOURCE }, user(OTHER))).toBe(true);
    expect(h.entries).toHaveLength(2);
  });

  it('describes what each user may do, leaving out what is not shared with them', async () => {
    const h = harness({ unowned: [{ resourceId: RESOURCE, createdBy: OWNER }] });
    await h.sharing.adopt({ resourceId: RESOURCE });
    h.revokePublic();
    const listed = [{ resourceId: RESOURCE, createdBy: OWNER }];
    expect(await h.sharing.describe(listed, user(OWNER))).toEqual([
      { resourceId: RESOURCE, owner: { id: OWNER, name: 'Owner Name' }, permissions: 15 },
    ]);
    expect(await h.sharing.describe(listed, user(OTHER))).toEqual([null]);
  });

  it('names the owner the ACL holds now, not who made it', async () => {
    const h = harness({ unowned: [{ resourceId: RESOURCE, createdBy: OWNER }] });
    await h.sharing.adopt({ resourceId: RESOURCE });
    await h.deps.grantPermission(
      PrincipalType.USER,
      OTHER,
      ResourceType.EVENT_CONNECTION,
      RESOURCE,
      15,
    );
    h.deleteUser(OWNER);
    const [entry] = await h.sharing.describe(
      [{ resourceId: RESOURCE, createdBy: OWNER }],
      user(OTHER),
    );
    expect(entry?.owner).toEqual({ id: OTHER });
  });

  it('describes every connection with every bit for whoever manages events', async () => {
    const h = harness({ manager: true });
    const [entry] = await h.sharing.describe(
      [{ resourceId: RESOURCE, createdBy: OWNER }],
      user(OTHER),
    );
    expect(entry?.permissions).toBe(15);
  });

  it('runs the migration inside an existing tenant context without leaking it', async () => {
    const h = harness({ unowned: [{ resourceId: RESOURCE, createdBy: OWNER, tenantId: 't1' }] });
    await tenantStorage.run({ tenantId: 'outer' }, async () => {
      await h.sharing.migrate();
      expect(getTenantId()).toBe('outer');
    });
    expect(h.entries.every((e) => e.tenant === 't1')).toBe(true);
  });
});
