import os from 'node:os';
import path from 'node:path';
import mongoose from 'mongoose';
import { Readable } from 'node:stream';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { promises as fs, createReadStream } from 'node:fs';
import {
  FileSources,
  ResourceType,
  PrincipalType,
  exhibitsConfigSchema,
} from 'librechat-data-provider';
import {
  logger,
  AppService,
  runAsSystem,
  createModels,
  createMethods,
  tenantStorage,
} from '@librechat/data-schemas';
import type {
  ArtifactSnapshot,
  LeanArtifactBlob,
  IArtifactBlob,
  AllMethods,
  AppConfig,
  IArtifact,
} from '@librechat/data-schemas';
import type { ArtifactStorageStrategy } from './store';
import { createArtifactSweeper } from './sweep';
import { createArtifactStore } from './store';

const LARGE = 'é'.repeat(64 * 1024);
const limits = {
  fileSize: 2 * 1024 * 1024,
  versionSize: 20 * 1024 * 1024,
  files: 200,
  versions: 200,
  labelled: 100,
  uploads: 5,
};
const author = new mongoose.Types.ObjectId();
const userId = author.toString();

let root: string;
let server: MongoMemoryServer;
let db: AllMethods;
let config: AppConfig;
let Artifact: mongoose.Model<IArtifact>;
let ArtifactBlob: mongoose.Model<IArtifactBlob>;

const onDisk = (filepath: string) => path.join(root, filepath.replace('/uploads/', ''));

/** The local file strategy, reduced to what a store needs, on a real directory. */
const disk = {
  saveBuffer: jest.fn(async ({ userId: owner, fileName, buffer }) => {
    await fs.mkdir(path.join(root, owner), { recursive: true });
    await fs.writeFile(path.join(root, owner, fileName), buffer);
    return `/uploads/${owner}/${fileName}`;
  }),
  getDownloadStream: jest.fn(async (_req, filepath) => createReadStream(onDisk(filepath))),
  deleteFile: jest.fn(async (_req, { filepath }) => fs.rm(onDisk(filepath), { force: true })),
} satisfies ArtifactStorageStrategy;

const store = createArtifactStore({
  getFileStrategy: () => FileSources.local,
  getStrategyFunctions: () => disk,
});
const errors = jest.fn();

/** A sweep without its timer. */
async function sweep(region?: string): Promise<void> {
  const { runOnce, stop } = createArtifactSweeper({
    db,
    store,
    runAsSystem,
    getRegion: () => region,
    logger: { error: errors },
    loadConfig: async () => undefined,
  })();
  stop();
  await runOnce();
}

const stored = async (): Promise<string[]> =>
  (await fs.readdir(root, { recursive: true })).filter((name) => name.includes('exhibit-'));

beforeAll(async () => {
  logger.silent = true;
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'exhibit-'));
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  ({ Artifact, ArtifactBlob } = createModels(mongoose));
  db = createMethods(mongoose);
  config = await AppService({ config: {} });
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
  await fs.rm(root, { recursive: true, force: true });
});

afterEach(async () => {
  jest.clearAllMocks();
  await mongoose.connection.dropDatabase();
  await fs.rm(root, { recursive: true, force: true });
  await fs.mkdir(root);
});

async function create(content = LARGE, tenantId?: string): Promise<ArtifactSnapshot> {
  const result = await db.createArtifact(
    { author, title: 'Report', kind: 'html', files: [{ path: 'index.html', content }] },
    limits,
    store.createReserver({ config, userId, tenantId }),
  );
  if (!result.ok) {
    throw new Error(result.error.code);
  }
  return result.value;
}

async function blobOf({ version }: ArtifactSnapshot): Promise<LeanArtifactBlob> {
  const blob = await ArtifactBlob.findById(version.files[0].blobId).lean<LeanArtifactBlob>();
  if (!blob) {
    throw new Error('Content of a version is missing');
  }
  return blob;
}

/** Deletes an artifact the way a request does, then lets every waiting period pass. */
async function remove({ artifact }: ArtifactSnapshot): Promise<void> {
  const deleted = await db.tombstoneArtifact(artifact.artifactId);
  if (deleted) {
    await db.purgeArtifact(deleted);
  }
}
const ripen = async (): Promise<void> => {
  await ArtifactBlob.updateMany({ checkAt: { $exists: true } }, { $set: { checkAt: new Date(0) } });
  await Artifact.updateMany(
    { deletingAt: { $exists: true } },
    { $set: { deletingAt: new Date(0) } },
  );
};

describe('artifact store', () => {
  it('writes large content under the writer and reads the same text back', async () => {
    const blob = await blobOf(await create());
    expect(blob.storage).toEqual({
      source: FileSources.local,
      filepath: `/uploads/${userId}/exhibit-${blob._id.toString()}`,
      userId,
    });
    expect(blob.content).toBeUndefined();
    expect(blob.storage && (await store.read({ storage: blob.storage })).toString()).toBe(LARGE);
  });

  it('does not publish when the provider wrote somewhere else', async () => {
    disk.saveBuffer.mockResolvedValueOnce(`/uploads/${userId}/elsewhere`);
    await expect(create()).rejects.toThrow('outside its reserved location');
    expect(await Artifact.countDocuments({ currentVersion: { $gt: 0 } })).toBe(0);
  });

  it('asks Firebase for the address of the object before reading it', async () => {
    const address = 'https://firebasestorage.example/v0/b/bucket/o/real?alt=media&token=t';
    const getFileURL = jest.fn(async () => address);
    const getDownloadStream = jest.fn(async () => Readable.from(['stored']));
    const firebase = createArtifactStore({
      getFileStrategy: () => FileSources.firebase,
      getStrategyFunctions: () => ({ ...disk, getFileURL, getDownloadStream }),
    });
    const { storage } = await firebase.createReserver({ config, userId })('exhibit-1');
    expect(getFileURL).not.toHaveBeenCalled();

    expect((await firebase.read({ storage })).toString()).toBe('stored');
    expect(getFileURL).toHaveBeenCalledWith(
      expect.objectContaining({ basePath: `uploads/${userId}`, fileName: 'exhibit-1' }),
    );
    expect(getDownloadStream).toHaveBeenCalledWith(expect.anything(), address);

    getFileURL.mockResolvedValueOnce('');
    await expect(firebase.read({ storage })).rejects.toThrow('no address');
  });

  it('uploads no more files at a time than the limit', async () => {
    let active = 0;
    let peak = 0;
    const save = disk.saveBuffer.getMockImplementation();
    disk.saveBuffer.mockImplementation(async (params) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return `/uploads/${params.userId}/${params.fileName}`;
    });
    const files = Array.from({ length: 12 }, (_, i) => ({
      path: `${i}.txt`,
      content: LARGE + i,
    }));
    const result = await db.createArtifact(
      { author, title: 'Many', kind: 'html', files, entry: '0.txt' },
      { ...limits, uploads: 3 },
      store.createReserver({ config, userId }),
    );
    if (save) {
      disk.saveBuffer.mockImplementation(save);
    }
    expect(result.ok).toBe(true);
    expect(peak).toBe(3);
  });
});

describe('artifact sweep', () => {
  it('removes a deleted artifact completely and keeps the others readable', async () => {
    const kept = await create();
    const gone = await create();
    expect(await stored()).toHaveLength(2);
    await remove(gone);
    await ripen();
    await sweep();
    await ripen();
    await sweep();

    const { storage } = await blobOf(kept);
    expect(await stored()).toHaveLength(1);
    expect(storage && (await store.read({ storage })).toString()).toBe(LARGE);
    expect(await Artifact.find().distinct('artifactId')).toEqual([kept.artifact.artifactId]);
    expect(await ArtifactBlob.countDocuments()).toBe(1);
    expect(errors).not.toHaveBeenCalled();
  });

  it('removes what a creation left without an owner, in every tenant, and nothing else', async () => {
    const inTenant = (tenantId: string, hasOwner: boolean) =>
      tenantStorage.run({ tenantId }, async () => {
        const { artifact } = await create(LARGE, tenantId);
        if (hasOwner) {
          const { USER } = PrincipalType;
          await db.grantPermission(USER, author, ResourceType.ARTIFACT, artifact._id, 15, author);
        }
        return artifact.artifactId;
      });
    const kept = await inTenant('acme', true);
    await inTenant('acme', false);
    await inTenant('other', false);
    await runAsSystem(async () => {
      await Artifact.updateMany({}, { $set: { checkAt: new Date(0) } });
    });
    for (let pass = 0; pass < 3; pass++) {
      await sweep();
      await runAsSystem(ripen);
    }
    const left = await runAsSystem(() => Artifact.find().lean<IArtifact[]>());
    expect(left).toEqual([expect.objectContaining({ artifactId: kept, currentVersion: 1 })]);
    expect(await stored()).toHaveLength(1);
    expect(errors).not.toHaveBeenCalled();
  });

  it('deletes as the user who stored the content, in that tenant', async () => {
    const snapshot = await tenantStorage.run({ tenantId: 'acme' }, async () => {
      const created = await create(LARGE, 'acme');
      await remove(created);
      return created;
    });
    await sweep();
    expect(disk.deleteFile).toHaveBeenCalledTimes(1);
    const [request, file] = disk.deleteFile.mock.calls[0];
    expect(request.user).toEqual({ id: userId, _id: userId, tenantId: 'acme' });
    expect(file).toMatchObject({ user: userId, tenantId: 'acme' });
    expect(file.filepath).toContain(snapshot.version.files[0].blobId.toString());
  });

  it('touches nothing stored in another region', async () => {
    const snapshot = await create();
    await ArtifactBlob.updateMany({}, { $set: { 'storage.storageRegion': 'eu-west-1' } });
    await remove(snapshot);
    await sweep('us-east-1');
    expect(disk.deleteFile).not.toHaveBeenCalled();
    expect(await ArtifactBlob.countDocuments()).toBe(1);
    await sweep('eu-west-1');
    expect(disk.deleteFile).toHaveBeenCalledTimes(1);
    expect(await ArtifactBlob.countDocuments()).toBe(0);
  });

  it('keeps the row of an object the provider refused to delete, and still does the rest', async () => {
    await remove(await create());
    await remove(await create());
    disk.deleteFile.mockRejectedValueOnce(new Error('provider down'));
    await sweep();
    expect(await stored()).toHaveLength(1);
    expect(await ArtifactBlob.find().distinct('state')).toEqual(['doomed']);
    expect(errors).toHaveBeenCalledTimes(1);

    await sweep();
    expect(disk.deleteFile).toHaveBeenCalledTimes(2);
    await ripen();
    await sweep();
    expect(await stored()).toHaveLength(0);
    expect(await ArtifactBlob.countDocuments()).toBe(0);
  });

  it('works through more than one batch, with several servers at once', async () => {
    for (let i = 0; i < 8; i++) {
      await remove(await create(LARGE + i));
    }
    const servers = Array.from({ length: 3 }, () =>
      createArtifactSweeper({
        db,
        store,
        runAsSystem,
        getRegion: () => undefined,
        logger: { error: errors },
        loadConfig: async () => undefined,
      })({
        exhibits: exhibitsConfigSchema.parse({
          sweep: { intervalMs: 60_000, batchSize: 2, concurrency: 5 },
        }),
      }),
    );
    servers.forEach(({ stop }) => stop());
    await Promise.all(servers.map(({ runOnce }) => runOnce()));
    expect(await ArtifactBlob.countDocuments()).toBe(0);
    expect(await stored()).toHaveLength(0);
    expect(disk.deleteFile).toHaveBeenCalledTimes(8);
  });

  it('deletes no more objects at a time than configured', async () => {
    for (let i = 0; i < 6; i++) {
      await remove(await create(LARGE + i));
    }
    let active = 0;
    let peak = 0;
    let meet = () => {};
    const met = new Promise<void>((resolve) => {
      meet = resolve;
    });
    const erase = disk.deleteFile.getMockImplementation();
    disk.deleteFile.mockImplementation(async () => {
      active += 1;
      peak = Math.max(peak, active);
      if (active === 2) {
        meet();
      }
      /** Queries run before each deletion, so on a busy machine the second can be far behind. */
      await met;
      /** Time for a third, which must not come. */
      await new Promise((resolve) => setTimeout(resolve, 50));
      active -= 1;
    });
    const { runOnce, stop } = createArtifactSweeper({
      db,
      store,
      runAsSystem,
      getRegion: () => undefined,
      logger: { error: errors },
      loadConfig: async () => undefined,
    })({
      exhibits: exhibitsConfigSchema.parse({
        sweep: { intervalMs: 60_000, batchSize: 100, concurrency: 2 },
      }),
    });
    stop();
    await runOnce();
    if (erase) {
      disk.deleteFile.mockImplementation(erase);
    }
    expect(disk.deleteFile).toHaveBeenCalledTimes(6);
    expect(peak).toBe(2);
  });

  it('loads no configuration and touches no storage when nothing is due', async () => {
    await create('small');
    const loadConfig = jest.fn(async () => undefined);
    const { runOnce, stop } = createArtifactSweeper({
      db,
      store,
      loadConfig,
      runAsSystem,
      getRegion: () => undefined,
      logger: { error: errors },
    })();
    stop();
    await runOnce();
    expect(loadConfig).not.toHaveBeenCalled();
    expect(disk.deleteFile).not.toHaveBeenCalled();
  });

  it('reports a failing pass and runs again', async () => {
    const list = jest
      .spyOn(db, 'listDeletedArtifacts')
      .mockRejectedValueOnce(new Error('database down'));
    await sweep();
    expect(errors).toHaveBeenCalledTimes(1);
    list.mockRestore();
    await remove(await create());
    await sweep();
    expect(await stored()).toHaveLength(0);
  });
});
