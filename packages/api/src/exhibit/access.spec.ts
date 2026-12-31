import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels, logger } from '@librechat/data-schemas';
import {
  AccessRoleIds,
  PermissionBits,
  PrincipalType,
  ResourceType,
  SystemRoles,
} from 'librechat-data-provider';
import type { AllMethods } from '@librechat/data-schemas';
import type { ArtifactOperation, CheckArtifactAccess } from './access';
import { createArtifactAccess, createArtifactFilter } from './access';

let server: MongoMemoryServer;
let db: AllMethods;
let check: CheckArtifactAccess;

const hasCapability = jest.fn(async () => false);
const user = {
  id: new mongoose.Types.ObjectId().toString(),
  role: SystemRoles.USER,
  idOnTheSource: null,
};
const artifact = new mongoose.Types.ObjectId().toString();
const operations: ArtifactOperation[] = [
  'metadata',
  'content',
  'comment',
  'edit',
  'archive',
  'delete',
  'share',
  'withdraw',
];

beforeAll(async () => {
  logger.silent = true;
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  db = createMethods(mongoose);
  check = createArtifactAccess({ db, hasCapability });
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

beforeEach(async () => {
  hasCapability.mockResolvedValue(false);
  await mongoose.connection.dropDatabase();
  await db.seedDefaultRoles();
});

async function grant(
  role: AccessRoleIds,
  type: PrincipalType = PrincipalType.USER,
  id: string | null = user.id,
): Promise<void> {
  const found = await db.findRoleByIdentifier(role);
  if (!found) {
    throw new Error(`${role} was not seeded`);
  }
  await db.grantPermission(type, id, ResourceType.ARTIFACT, artifact, found.permBits, user.id);
}

/** What the user gets for each operation: `ok`, or the reason for the refusal. */
async function outcomes(): Promise<Record<string, string>> {
  const results = await Promise.all(operations.map((name) => check(user, artifact, name)));
  return Object.fromEntries(
    results.map((result, index) => [operations[index], result.ok ? 'ok' : result.error.code]),
  );
}

const viewer = {
  metadata: 'ok',
  content: 'ok',
  comment: 'forbidden',
  edit: 'forbidden',
  archive: 'forbidden',
  delete: 'forbidden',
  share: 'forbidden',
  withdraw: 'forbidden',
};
const all = (result: string) => Object.fromEntries(operations.map((name) => [name, result]));

describe('createArtifactAccess', () => {
  it('hides the artifact from a user without a grant', async () => {
    expect(await outcomes()).toEqual(all('not_found'));
  });

  it.each([
    [AccessRoleIds.ARTIFACT_VIEWER, viewer],
    [AccessRoleIds.ARTIFACT_COMMENTER, { ...viewer, comment: 'ok' }],
    [AccessRoleIds.ARTIFACT_CONTRIBUTOR, viewer],
    [AccessRoleIds.ARTIFACT_EDITOR, { ...viewer, comment: 'ok', edit: 'ok' }],
    [AccessRoleIds.ARTIFACT_OWNER, all('ok')],
  ])('gives %s its operations and no more', async (role, expected) => {
    await grant(role);
    expect(await outcomes()).toEqual(expected);
  });

  /** The numbers are written out: databases have them from before there was a right to comment. */
  it.each([
    [1, 'forbidden'],
    [3, 'ok'],
    [15, 'ok'],
  ])('takes a grant that was stored as %i for the right to comment: %s', async (bits, expected) => {
    await db.grantPermission(
      PrincipalType.USER,
      user.id,
      ResourceType.ARTIFACT,
      artifact,
      bits,
      user.id,
    );
    expect((await outcomes()).comment).toBe(expected);
  });

  it('counts grants to a group, to a role and to everyone', async () => {
    const group = await db.createGroup({
      name: 'Team',
      source: 'local',
      memberIds: [user.id],
    });
    const principals: [PrincipalType, string | null][] = [
      [PrincipalType.GROUP, group._id.toString()],
      [PrincipalType.ROLE, SystemRoles.USER],
      [PrincipalType.PUBLIC, null],
    ];
    for (const [type, id] of principals) {
      await grant(AccessRoleIds.ARTIFACT_VIEWER, type, id);
      expect(await outcomes()).toEqual(viewer);
      await db.deleteAclEntries({});
    }
  });

  it('adds the right to comment that a group has to the view of a person', async () => {
    const group = await db.createGroup({ name: 'Team', source: 'local', memberIds: [user.id] });
    await grant(AccessRoleIds.ARTIFACT_VIEWER);
    await grant(AccessRoleIds.ARTIFACT_COMMENTER, PrincipalType.GROUP, group._id.toString());
    expect(await outcomes()).toEqual({ ...viewer, comment: 'ok' });
  });

  it('returns the bits the caller holds', async () => {
    await grant(AccessRoleIds.ARTIFACT_EDITOR);
    expect(await check(user, artifact, 'content')).toEqual({
      ok: true,
      permissions: PermissionBits.VIEW | PermissionBits.EDIT,
    });
  });

  it('opens the record and its life cycle to a manager, but neither content nor edits', async () => {
    hasCapability.mockResolvedValue(true);
    expect(await outcomes()).toEqual({
      metadata: 'ok',
      content: 'not_found',
      comment: 'not_found',
      edit: 'not_found',
      archive: 'ok',
      delete: 'ok',
      share: 'not_found',
      withdraw: 'ok',
    });
    expect(await check(user, artifact, 'metadata')).toEqual({ ok: true, permissions: 0 });
  });

  it('gives the same answers for many artifacts at once, and asks no capability', async () => {
    hasCapability.mockResolvedValue(true);
    const filter = createArtifactFilter({ db });
    const other = new mongoose.Types.ObjectId().toString();
    const roles = [
      AccessRoleIds.ARTIFACT_VIEWER,
      AccessRoleIds.ARTIFACT_EDITOR,
      AccessRoleIds.ARTIFACT_OWNER,
    ];
    for (const role of roles) {
      await grant(role);
      for (const operation of ['content', 'edit', 'share'] as const) {
        const { ok } = await check(user, artifact, operation);
        const found = await filter(user, [other, artifact], operation);
        expect(Array.from(found)).toEqual(ok ? [artifact] : []);
      }
      await db.deleteAclEntries({});
    }
    expect(await filter(user, [], 'share')).toEqual(new Set());
  });

  it('throws when grants cannot be read instead of reporting none', async () => {
    jest.spyOn(mongoose.models.AclEntry, 'find').mockImplementationOnce(() => {
      throw new Error('down');
    });
    await expect(check(user, artifact, 'content')).rejects.toThrow('down');
  });
});
