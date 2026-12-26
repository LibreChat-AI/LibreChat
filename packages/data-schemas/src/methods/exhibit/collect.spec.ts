import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { PermissionBits, PrincipalType, ResourceType } from 'librechat-data-provider';
import type {
  ReserveArtifactObject,
  ArtifactContent,
  PublishArtifactInput,
  LeanArtifactBlob,
  ArtifactSnapshot,
  IArtifactVersion,
  ArtifactLimits,
  ArtifactResult,
  IArtifactBlob,
  LeanArtifact,
  IArtifact,
} from '~/types/exhibit';
import { BLOB_CLAIM_MS, BLOB_RETRY_MS, PURGE_DELAY_MS } from './collect';
import { runAsSystem, tenantStorage } from '~/config/tenantContext';
import { createAclEntryMethods } from '~/methods/aclEntry';
import { BLOB_LEASE_MS, WRITER_LIMIT_MS } from './publish';
import { INLINE_CONTENT_MAX_BYTES } from './manifest';
import { createExhibitMethods } from './index';
import { createModels } from '~/models';
import logger from '~/config/winston';

const limits: ArtifactLimits = {
  fileSize: 2 * 1024 * 1024,
  versionSize: 20 * 1024 * 1024,
  files: 200,
  versions: 200,
  labelled: 100,
  uploads: 5,
};
const large = (fill: string): string => fill.repeat(INLINE_CONTENT_MAX_BYTES + 1);

const acl = createAclEntryMethods(mongoose);
const methods = createExhibitMethods(mongoose, acl);
const author = new mongoose.Types.ObjectId();

let server: MongoMemoryServer;
let Artifact: mongoose.Model<IArtifact>;
let ArtifactVersion: mongoose.Model<IArtifactVersion>;
let ArtifactBlob: mongoose.Model<IArtifactBlob>;

/** An object store that records what it holds. */
const objects = new Map<string, ArtifactContent>();
const reserve: ReserveArtifactObject = async (name) => ({
  storage: { source: 'local', filepath: `/uploads/${name}`, userId: author.toString() },
  write: async (content) => {
    objects.set(`/uploads/${name}`, content);
  },
});

beforeAll(async () => {
  logger.silent = true;
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
  ({ Artifact, ArtifactVersion, ArtifactBlob } = createModels(mongoose));
  await Promise.all([
    Artifact.createIndexes(),
    ArtifactVersion.createIndexes(),
    ArtifactBlob.createIndexes(),
  ]);
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

afterEach(async () => {
  jest.restoreAllMocks();
  objects.clear();
  await Promise.all([
    Artifact.deleteMany({}),
    ArtifactVersion.deleteMany({}),
    ArtifactBlob.deleteMany({}),
    acl.deleteAclEntries({}),
  ]);
});

function unwrap<T>(result: ArtifactResult<T>): T {
  if (!result.ok) {
    throw new Error(`Expected success, got ${result.error.code}`);
  }
  return result.value;
}

const create = async (content: string, store = reserve): Promise<ArtifactSnapshot> =>
  unwrap(
    await methods.createArtifact(
      { author, title: 'Report', kind: 'html', files: [{ path: 'index.html', content }] },
      limits,
      store,
    ),
  );

const publish = async (
  artifactId: string,
  baseVersion: number,
  content: string,
  extra: Partial<PublishArtifactInput> = {},
  versions = limits.versions,
): Promise<ArtifactSnapshot> =>
  unwrap(
    await methods.publishArtifact(
      {
        artifactId,
        baseVersion,
        user: author,
        files: [{ path: 'index.html', content }],
        ...extra,
      },
      { ...limits, versions },
      reserve,
    ),
  );

/** Moves the clock of every lease and schedule back, as if `ms` had passed. */
async function elapse(ms: number): Promise<void> {
  const [blobs, artifacts, unchecked] = await Promise.all([
    ArtifactBlob.find({ checkAt: { $exists: true } }).lean<LeanArtifactBlob[]>(),
    Artifact.find({ deletingAt: { $exists: true } }).lean<LeanArtifact[]>(),
    Artifact.find({ checkAt: { $exists: true } }).lean<LeanArtifact[]>(),
  ]);
  const earlier = (date?: Date) => new Date((date?.getTime() ?? 0) - ms);
  await Promise.all([
    ...blobs.map(({ _id, checkAt }) =>
      ArtifactBlob.updateOne({ _id }, { $set: { checkAt: earlier(checkAt) } }),
    ),
    ...artifacts.map(({ _id, deletingAt }) =>
      Artifact.updateOne({ _id }, { $set: { deletingAt: earlier(deletingAt) } }),
    ),
    ...unchecked.map(({ _id, checkAt }) =>
      Artifact.updateOne({ _id }, { $set: { checkAt: earlier(checkAt) } }, { timestamps: false }),
    ),
  ]);
}

/** One full collector pass; returns how many blobs it removed. */
async function collect(): Promise<number> {
  let removed = 0;
  for (const due of await methods.listDueArtifactBlobs(100)) {
    const blob = await methods.condemnArtifactBlob(due);
    if (blob) {
      objects.delete(blob.storage?.filepath ?? '');
      await methods.removeArtifactBlob(blob);
      removed += 1;
    }
  }
  return removed;
}

const blobOf = async ({ version }: ArtifactSnapshot): Promise<LeanArtifactBlob> => {
  const blob = await ArtifactBlob.findById(version.files[0].blobId).lean<LeanArtifactBlob>();
  if (!blob) {
    throw new Error('Content of a version is missing');
  }
  return blob;
};

/** Version 1 pruned by version 2, with its content due for examination. */
async function orphan(): Promise<{ live: ArtifactSnapshot; due: LeanArtifactBlob }> {
  const first = await create(large('a'));
  const live = await publish(first.artifact.artifactId, 1, large('b'), {}, 1);
  await elapse(BLOB_LEASE_MS);
  return { live, due: await blobOf(first) };
}

describe('large content', () => {
  it('goes to the object store, small content stays in the row', async () => {
    const small = await create('small');
    expect(await blobOf(small)).toMatchObject({ content: 'small', state: 'ready' });
    expect(objects.size).toBe(0);

    const blob = await blobOf(await create(large('a')));
    expect(blob).toMatchObject({ state: 'ready', size: INLINE_CONTENT_MAX_BYTES + 1 });
    expect(blob.content).toBeUndefined();
    expect(objects.get(blob.storage?.filepath ?? '')).toBe(large('a'));
  });

  it('records the location before the upload starts', async () => {
    let during: IArtifactBlob | null = null;
    await create(large('a'), async (name) => {
      const { storage } = await reserve(name);
      return {
        storage,
        write: async () => {
          during = await ArtifactBlob.findOne({ 'storage.filepath': storage.filepath }).lean();
        },
      };
    });
    expect(during).toMatchObject({ state: 'pending' });
  });

  it('is stored once when a later version repeats it', async () => {
    const { artifact } = await create(large('a'));
    const files = [{ path: 'copy.html', content: large('a') }];
    await publish(artifact.artifactId, 1, '', { files });
    expect(objects.size).toBe(1);
  });

  it('is not used, and is cleaned up, when its upload fails', async () => {
    const { artifact } = await create('small');
    const failing: ReserveArtifactObject = async (name) => {
      const { storage, write } = await reserve(name);
      return {
        storage,
        write: async (content) => {
          await write(content);
          throw new Error('provider answered too late');
        },
      };
    };
    await expect(
      methods.publishArtifact(
        {
          artifactId: artifact.artifactId,
          baseVersion: 1,
          user: author,
          files: [{ path: 'b.html', content: large('b') }],
        },
        limits,
        failing,
      ),
    ).rejects.toThrow('provider answered too late');
    expect((await methods.getArtifact(artifact.artifactId))?.currentVersion).toBe(1);

    expect(await collect()).toBe(0);
    expect(objects.size).toBe(1);
    await elapse(BLOB_LEASE_MS);
    expect(await collect()).toBe(1);
    expect(objects.size).toBe(0);
    expect(await ArtifactBlob.countDocuments()).toBe(1);
  });

  describe('with more files than are uploaded at once', () => {
    const files = Array.from({ length: 8 }, (_, i) => ({
      path: `${i}.txt`,
      content: large(`${i}`),
    }));
    /** Counts the writes that start; `during` runs inside each of them. */
    const counting = (during: (started: number) => Promise<void>) => {
      const counter = { started: 0 };
      const store: ReserveArtifactObject = async (name) => ({
        storage: (await reserve(name)).storage,
        write: async () => {
          counter.started += 1;
          await during(counter.started);
        },
      });
      const run = () =>
        methods.createArtifact(
          { author, title: 'Many', kind: 'html', files, entry: '0.txt' },
          limits,
          store,
        );
      return { counter, run };
    };

    it('starts no upload after the writer limit', async () => {
      const start = Date.now();
      const { counter, run } = counting(async () => {
        jest.spyOn(Date, 'now').mockReturnValue(start + WRITER_LIMIT_MS + 60_000);
      });
      await expect(run()).rejects.toThrow('too long');
      expect(counter.started).toBe(1);
    });

    it('starts no upload after another one failed', async () => {
      let open = () => {};
      const slow = new Promise<void>((resolve) => (open = resolve));
      const { counter, run } = counting(async (started) => {
        if (started === 1) {
          throw new Error('provider down');
        }
        await slow;
      });
      await expect(run()).rejects.toThrow('provider down');
      open();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(counter.started).toBe(5);
    });

    describe('that are loaded first', () => {
      const copying = (load: (path: string) => Promise<string>) =>
        files.map(({ path, content }) => ({
          path,
          size: Buffer.byteLength(content),
          sha256: path.padStart(64, '0'),
          load: () => load(path),
        }));
      const create = (load: (path: string) => Promise<string>, write: () => Promise<void>) =>
        methods.createArtifact(
          { author, title: 'Copy', kind: 'html', files: copying(load), entry: '0.txt' },
          limits,
          async (name) => ({ storage: (await reserve(name)).storage, write }),
        );

      it('starts no upload when loading took longer than the writer limit', async () => {
        const start = Date.now();
        const write = jest.fn(async () => undefined);
        const load = async () => {
          jest.spyOn(Date, 'now').mockReturnValue(start + WRITER_LIMIT_MS + 60_000);
          return 'late';
        };
        await expect(create(load, write)).rejects.toThrow('too long');
        expect(write).not.toHaveBeenCalled();
      });

      it('starts no upload for what was still loading when another one failed', async () => {
        let open = () => {};
        const slow = new Promise<void>((resolve) => (open = resolve));
        const write = jest.fn(async () => undefined);
        const load = async (path: string) => {
          if (path === '0.txt') {
            throw new Error('source down');
          }
          await slow;
          return path;
        };
        await expect(create(load, write)).rejects.toThrow('source down');
        open();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(write).not.toHaveBeenCalled();
      });
    });
  });

  it('is left to a server of the region it is stored in', async () => {
    const regional: ReserveArtifactObject = async (name) => {
      const { storage, write } = await reserve(name);
      return { storage: { ...storage, storageRegion: 'eu-west-1' }, write };
    };
    const far = await blobOf(await create(large('a'), regional));
    const near = await blobOf(await create(large('b')));
    await elapse(BLOB_LEASE_MS);
    const due = async (region?: string) =>
      (await methods.listDueArtifactBlobs(100, region)).map(({ _id }) => _id.toString()).sort();
    expect(await due()).toEqual([near._id.toString()]);
    expect(await due('us-east-1')).toEqual([near._id.toString()]);
    expect(await due('eu-west-1')).toEqual([far._id.toString(), near._id.toString()].sort());
  });

  it('loses nothing live when a publish cannot learn its outcome', async () => {
    const { artifact } = await create('small');
    const { artifactId } = artifact;
    const exec = mongoose.Query.prototype.exec;
    let lost = false;
    jest.spyOn(mongoose.Query.prototype, 'exec').mockImplementation(async function (
      this: mongoose.Query<unknown, unknown> & { op?: string },
    ) {
      const moves = this.op === 'findOneAndUpdate' && this.get('currentVersion') !== undefined;
      const answer = await exec.call(this);
      if (lost || !moves) {
        return answer;
      }
      /** Version 2 is live, but before its writer hears of it, version 3 replaces and prunes it. */
      lost = true;
      await publish(artifactId, 2, large('c'), {}, 1);
      throw new Error('answer lost');
    });
    await expect(publish(artifactId, 1, large('b'))).rejects.toThrow('answer lost');
    expect([...objects.values()].sort()).toEqual([large('b'), large('c')]);

    await elapse(BLOB_LEASE_MS);
    await collect();
    expect([...objects.values()]).toEqual([large('c')]);
    expect(await methods.getArtifactSnapshot(artifactId)).toMatchObject({ version: { number: 3 } });
  });

  it('is not used when it was collected during an endless upload', async () => {
    const slow: ReserveArtifactObject = async (name) => ({
      storage: (await reserve(name)).storage,
      write: async () => {
        await elapse(BLOB_LEASE_MS);
        await collect();
      },
    });
    await expect(create(large('a'), slow)).rejects.toThrow('collected before it could be used');
    expect(await ArtifactVersion.countDocuments()).toBe(0);
  });
});

describe('collecting', () => {
  it('removes content only a pruned version used and keeps everything else', async () => {
    const { live } = await orphan();
    expect(await collect()).toBe(1);
    expect([...objects.values()]).toEqual([large('b')]);
    const kept = await blobOf(live);
    expect(kept.state).toBe('ready');
    expect(kept.checkAt).toBeUndefined();
    expect(await methods.listDueArtifactBlobs(100)).toHaveLength(0);
  });

  it('leaves content alone once a writer has leased it', async () => {
    const { live, due } = await orphan();
    await publish(live.artifact.artifactId, 2, large('a'), {}, 1);
    expect(await methods.condemnArtifactBlob(due)).toBeNull();
    expect(await ArtifactBlob.findById(due._id)).toMatchObject({ state: 'ready' });
    await elapse(BLOB_LEASE_MS);
    expect(await collect()).toBe(1);
    expect([...objects.values()]).toEqual([large('a')]);
  });

  it('cannot take content a writer has leased but not yet referred to', async () => {
    const { live, due } = await orphan();
    let taken: LeanArtifactBlob | null | undefined;
    /** Places for new content are reserved after the lease and before the version row. */
    const midway: ReserveArtifactObject = async (name) => {
      taken = await methods.condemnArtifactBlob(due);
      return reserve(name);
    };
    const restored = unwrap(
      await methods.publishArtifact(
        {
          artifactId: live.artifact.artifactId,
          baseVersion: 2,
          user: author,
          files: [
            { path: 'index.html', content: large('a') },
            { path: 'new.html', content: large('c') },
          ],
        },
        limits,
        midway,
      ),
    );
    expect(taken).toBeNull();
    expect(restored.version.files[0].blobId).toEqual(due._id);
    expect(await blobOf(restored)).toMatchObject({ state: 'ready' });
  });

  it('gives a blob to only one collector', async () => {
    const { due } = await orphan();
    const results = await Promise.all([
      methods.condemnArtifactBlob(due),
      methods.condemnArtifactBlob(due),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('takes over from a collector that died, and ignores one that merely stalled', async () => {
    const { live } = await orphan();
    const id = live.version.files[0].blobId;
    const [due] = await ArtifactBlob.find({ _id: id }).lean<LeanArtifactBlob[]>();
    const exists = ArtifactVersion.exists.bind(ArtifactVersion);
    /** The first collector pauses before its reference check. The version goes away and is replaced. */
    jest.spyOn(ArtifactVersion, 'exists').mockImplementationOnce((filter) => {
      const query = exists({ ...filter, number: -1 });
      const run = query.exec.bind(query);
      query.exec = async () => {
        await elapse(BLOB_CLAIM_MS);
        expect(await collect()).toBe(1);
        expect((await blobOf(live)).state).toBe('ready');
        return run();
      };
      return query;
    });
    expect(await methods.condemnArtifactBlob(due)).toBeNull();
    expect(await blobOf(live)).toMatchObject({ state: 'ready' });
    expect([...objects.values()]).toEqual([large('b')]);
  });

  it('keeps the new date when a version is dropped during the reference check', async () => {
    const first = await create(large('a'));
    await elapse(BLOB_LEASE_MS);
    const [due] = await methods.listDueArtifactBlobs(1);
    const exists = ArtifactVersion.exists.bind(ArtifactVersion);
    jest.spyOn(ArtifactVersion, 'exists').mockImplementationOnce((filter) => {
      const query = exists(filter);
      const run = query.exec.bind(query);
      query.exec = async () => {
        const found = await run();
        await publish(first.artifact.artifactId, 1, large('b'), {}, 1);
        return found;
      };
      return query;
    });
    expect(await methods.condemnArtifactBlob(due)).toBeNull();
    expect(await ArtifactBlob.findById(due._id)).toMatchObject({
      state: 'ready',
      checkAt: expect.any(Date),
    });
    await elapse(BLOB_LEASE_MS);
    await collect();
    expect([...objects.values()]).toEqual([large('b')]);
  });

  it('finishes a deletion that stopped halfway and retries a refused one later', async () => {
    const { due } = await orphan();
    const doomed = await methods.condemnArtifactBlob(due);
    expect(doomed).toMatchObject({ state: 'doomed', storage: due.storage });
    expect(await methods.listDueArtifactBlobs(100)).not.toContainEqual(
      expect.objectContaining({ _id: due._id }),
    );
    await elapse(BLOB_CLAIM_MS);
    const [again] = (await methods.listDueArtifactBlobs(100)).filter((blob) =>
      blob._id.equals(due._id),
    );
    const retaken = await methods.condemnArtifactBlob(again);
    expect(retaken?.state).toBe('doomed');
    if (retaken) {
      await methods.deferArtifactBlob(retaken);
    }
    const deferred = await ArtifactBlob.findById(due._id);
    expect(deferred?.checkAt?.getTime()).toBeGreaterThan(Date.now() + BLOB_RETRY_MS - 60_000);
  });

  it('never removes content that was not condemned first', async () => {
    const blob = await blobOf(await create('one'));
    await methods.removeArtifactBlob(blob);
    expect(await ArtifactBlob.countDocuments()).toBe(1);
  });
});

describe('deleting an artifact', () => {
  const tombstone = async (artifactId: string): Promise<LeanArtifact> => {
    const artifact = await methods.tombstoneArtifact(artifactId);
    if (!artifact) {
      throw new Error('Nothing to delete');
    }
    return artifact;
  };

  it('removes versions and content, then the tombstone, and leaves other artifacts alone', async () => {
    const { artifact } = await create(large('a'));
    await publish(artifact.artifactId, 1, 'small');
    const other = await create(large('a'));
    await methods.purgeArtifact(await tombstone(artifact.artifactId));
    expect(await ArtifactVersion.countDocuments({ artifactId: artifact.artifactId })).toBe(0);
    expect(await methods.listDeletedArtifacts(100)).toHaveLength(0);
    expect(await collect()).toBe(2);

    await elapse(PURGE_DELAY_MS);
    const [pending] = await methods.listDeletedArtifacts(100);
    expect(await methods.finishArtifactDeletion(pending)).toBe(true);
    expect(await Artifact.find().distinct('artifactId')).toEqual([other.artifact.artifactId]);
    expect(await blobOf(other)).toMatchObject({ state: 'ready' });
    expect(objects.size).toBe(1);
  });

  it('finishes from the tombstone alone and catches a writer that was mid-publish', async () => {
    const { artifact } = await create(large('a'));
    const deleted = await tombstone(artifact.artifactId);
    await ArtifactVersion.updateOne({ artifactId: artifact.artifactId }, { $set: { number: 9 } });

    await elapse(PURGE_DELAY_MS);
    const [pending] = await methods.listDeletedArtifacts(100);
    expect(await methods.finishArtifactDeletion(pending)).toBe(false);
    expect(await methods.listDeletedArtifacts(100)).toHaveLength(0);
    expect(await collect()).toBe(1);
    await elapse(PURGE_DELAY_MS);
    const [last] = await methods.listDeletedArtifacts(100);
    expect(last._id).toEqual(deleted._id);
    expect(await methods.finishArtifactDeletion(last)).toBe(true);
    const counts = [Artifact, ArtifactVersion, ArtifactBlob].map((model) =>
      mongoose.connection.collection(model.collection.name).countDocuments(),
    );
    expect(await Promise.all(counts)).toEqual([0, 0, 0]);
    expect(objects.size).toBe(0);
  });

  it('waits for an upload that may still be running', async () => {
    const { artifact } = await create('small');
    let finish = (): void => undefined;
    const started = new Promise<void>((resolve) => {
      const held: ReserveArtifactObject = async (name) => {
        const { storage, write } = await reserve(name);
        return {
          storage,
          write: async (content) => {
            resolve();
            await new Promise<void>((done) => (finish = done));
            await write(content);
          },
        };
      };
      void methods
        .publishArtifact(
          {
            artifactId: artifact.artifactId,
            baseVersion: 1,
            user: author,
            files: [{ path: 'b.html', content: large('b') }],
          },
          limits,
          held,
        )
        .then((result) => (outcome = result));
    });
    let outcome: ArtifactResult<ArtifactSnapshot> | undefined;
    await started;
    await methods.purgeArtifact(await tombstone(artifact.artifactId));
    expect(await collect()).toBe(1);
    finish();
    while (!outcome) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(outcome).toEqual({ ok: false, error: { code: 'not_found' } });
    expect(objects.size).toBe(1);
    await elapse(BLOB_LEASE_MS);
    expect(await collect()).toBe(1);
    expect(objects.size).toBe(0);
  });

  const saveReport = (artifactId: string, user: mongoose.Types.ObjectId) =>
    methods.saveArtifactReport({
      user,
      artifactId,
      number: 1,
      source: 'viewer',
      renderId: 'one',
      expiresAt: new Date(Date.now() + 86_400_000),
      report: { status: 'ok', errors: [], violations: [], failedRequests: [] },
    });

  it('removes reports of its own tenant only, also when the sweep does it', async () => {
    const Report = mongoose.models.ArtifactReport;
    const inTenant = <T>(tenantId: string, run: () => Promise<T>) =>
      tenantStorage.run({ tenantId }, run);
    const { artifactId } = await inTenant('a', async () => (await create('a')).artifact);
    await inTenant('a', () => saveReport(artifactId, author));
    await inTenant('b', () => saveReport(artifactId, author));
    await saveReport(artifactId, author);
    const deleted = await inTenant('a', () => tombstone(artifactId));
    await runAsSystem(() => methods.purgeArtifact(deleted));
    const left = await runAsSystem(async () => Report.find().lean<{ tenantId?: string }[]>());
    expect(left.map(({ tenantId }) => tenantId ?? 'none').sort()).toEqual(['b', 'none']);
    await runAsSystem(async () => Report.deleteMany({}));
  });

  it('removes what people reported about it', async () => {
    const Report = mongoose.models.ArtifactReport;
    const { artifact } = await create('mine');
    const other = await create('other');
    for (const { artifactId } of [artifact, other.artifact]) {
      const colleague = new mongoose.Types.ObjectId();
      await Promise.all([author, colleague].map((user) => saveReport(artifactId, user)));
    }
    await methods.purgeArtifact(await tombstone(artifact.artifactId));
    expect(await Report.distinct('artifactId')).toEqual([other.artifact.artifactId]);
    expect(await Report.countDocuments()).toBe(2);
    await Report.deleteMany({});
  });

  it('refuses to purge an artifact that is not being deleted', async () => {
    const { artifact } = await create('one');
    await expect(methods.purgeArtifact(artifact)).rejects.toThrow('tombstoned');
    expect(await ArtifactVersion.countDocuments()).toBe(1);
  });

  it('works across tenants from a system context', async () => {
    const inTenant = <T>(tenantId: string, run: () => Promise<T>) =>
      tenantStorage.run({ tenantId }, run);
    const ids = await Promise.all(
      ['a', 'b'].map((tenant) =>
        inTenant(tenant, async () => {
          const { artifact } = await create(large(tenant));
          await tombstone(artifact.artifactId);
          return artifact.artifactId;
        }),
      ),
    );
    await runAsSystem(async () => {
      await elapse(PURGE_DELAY_MS);
      const deleted = await methods.listDeletedArtifacts(100);
      expect(deleted.map((row) => row.artifactId).sort()).toEqual([...ids].sort());
      await Promise.all(deleted.map(methods.finishArtifactDeletion));
      expect((await methods.listDueArtifactBlobs(100)).map((blob) => blob.tenantId).sort()).toEqual(
        ['a', 'b'],
      );
      expect(await collect()).toBe(2);
    });
    expect(objects.size).toBe(0);
  });
});

describe('a creation that recorded no owner', () => {
  const unchecked = () => methods.listUncheckedArtifacts(100);
  const check = async () => Promise.all((await unchecked()).map(methods.checkArtifact));
  const rows = () => Artifact.find().lean<LeanArtifact[]>();
  const grant = ({ artifact }: ArtifactSnapshot) =>
    acl.grantPermission(
      PrincipalType.USER,
      author,
      ResourceType.ARTIFACT,
      artifact._id,
      15,
      author,
    );
  const creating = () =>
    methods.createArtifact(
      {
        author,
        title: 'Report',
        kind: 'html',
        files: [{ path: 'index.html', content: 'one' }],
        callKey: 'call',
      },
      limits,
      reserve,
    );

  beforeEach(() => Promise.all([Artifact.createIndexes(), ArtifactVersion.createIndexes()]));

  it('is deleted, but only after the time a creation can take', async () => {
    await create('one');
    expect(await unchecked()).toHaveLength(0);
    expect(await methods.countArtifacts(author.toString())).toBe(1);
    await elapse(PURGE_DELAY_MS);
    await check();
    expect(await methods.countArtifacts(author.toString())).toBe(0);
    expect(await rows()).toEqual([
      expect.objectContaining({ title: '', deletingAt: expect.any(Date) }),
    ]);
    expect(await unchecked()).toHaveLength(0);
  });

  it('is deleted as well when it stopped before the first version', async () => {
    await create('one');
    await Artifact.updateMany({}, { $set: { currentVersion: 0 } });
    await elapse(PURGE_DELAY_MS);
    await check();
    expect((await rows())[0].deletingAt).toBeInstanceOf(Date);
  });

  it('is told apart from one with an owner, which is looked at once', async () => {
    const snapshot = await create('one');
    await grant(snapshot);
    const { updatedAt } = snapshot.artifact;
    await elapse(PURGE_DELAY_MS);
    await check();
    const [row] = await rows();
    expect(row).not.toHaveProperty('checkAt');
    expect(row).not.toHaveProperty('deletingAt');
    expect(row.updatedAt).toEqual(updatedAt);
    /** Whatever happens to the grants later is no sign of a creation that failed. */
    await acl.deleteAclEntries({});
    await expect(methods.checkArtifact(row)).rejects.toThrow('due for a check');
    expect(await methods.getArtifact(row.artifactId)).not.toBeNull();
    await elapse(PURGE_DELAY_MS);
    expect(await unchecked()).toHaveLength(0);
  });

  it('is kept when a repeat starts after the sweep has found it', async () => {
    unwrap(await creating());
    await elapse(PURGE_DELAY_MS);
    const found = await unchecked();
    expect(found).toHaveLength(1);
    const repeated = unwrap(await creating());
    await Promise.all(found.map(methods.checkArtifact));
    expect(await methods.getArtifact(repeated.artifact.artifactId)).not.toBeNull();
    await grant(repeated);
    await elapse(PURGE_DELAY_MS);
    await check();
    expect(await methods.getArtifact(repeated.artifact.artifactId)).not.toBeNull();
  });

  it('is not suspected again because of a repeat after an owner was found', async () => {
    const created = unwrap(await creating());
    await grant(created);
    await elapse(PURGE_DELAY_MS);
    await check();
    expect(unwrap(await creating())).toMatchObject({ replayed: true, version: { number: 1 } });
    await acl.deleteAclEntries({});
    await elapse(PURGE_DELAY_MS);
    expect(await unchecked()).toHaveLength(0);
    expect(await methods.getArtifact(created.artifact.artifactId)).not.toBeNull();
  });

  it('is not handed out by a repeat that starts after its deletion', async () => {
    unwrap(await creating());
    await elapse(PURGE_DELAY_MS);
    await check();
    expect(await creating()).toEqual({ ok: false, error: { code: 'not_found' } });
  });
});

describe('deleting a user', () => {
  const OWNER = 15;
  const user = author.toString();
  const grant = (
    { artifact }: ArtifactSnapshot,
    id: mongoose.Types.ObjectId,
    bits: number = OWNER,
  ) =>
    acl.grantPermission(PrincipalType.USER, id, ResourceType.ARTIFACT, artifact._id, bits, author);
  const grants = ({ artifact }: ArtifactSnapshot) =>
    mongoose.models.AclEntry.countDocuments({ resourceId: artifact._id });
  const live = async () =>
    (await Artifact.find({ deletingAt: { $exists: false } }).lean<LeanArtifact[]>()).map(
      ({ artifactId }) => artifactId,
    );

  it('removes what only they own, with its versions, content and every grant on it', async () => {
    const mine = await create(large('a'));
    await publish(mine.artifact.artifactId, 1, 'small');
    await grant(mine, author);
    await grant(mine, new mongoose.Types.ObjectId(), PermissionBits.VIEW);

    expect(await methods.deleteUserArtifacts(user)).toBe(1);

    expect(await methods.getArtifact(mine.artifact.artifactId)).toBeNull();
    expect(await Artifact.findOne().lean<LeanArtifact>()).toMatchObject({ title: '' });
    expect(await ArtifactVersion.countDocuments()).toBe(0);
    expect(await grants(mine)).toBe(0);
    expect(await collect()).toBe(2);
    expect(objects.size).toBe(0);
  });

  it('keeps what someone else also owns or took over', async () => {
    const shared = await create('shared');
    const handedOver = await create('handed over');
    const colleague = new mongoose.Types.ObjectId();
    await Promise.all([
      grant(shared, author),
      grant(shared, colleague),
      grant(handedOver, colleague),
    ]);
    expect(await methods.deleteUserArtifacts(user)).toBe(0);
    expect((await live()).sort()).toEqual(
      [shared.artifact.artifactId, handedOver.artifact.artifactId].sort(),
    );
    expect(await grants(handedOver)).toBe(1);
    expect(await ArtifactVersion.countDocuments()).toBe(2);
  });

  it('keeps artifacts of other users that are only shared with them', async () => {
    const other = await create('other');
    await Artifact.updateMany({}, { $set: { author: new mongoose.Types.ObjectId() } });
    await grant(other, author, PermissionBits.VIEW | PermissionBits.EDIT);
    expect(await methods.deleteUserArtifacts(user)).toBe(0);
    expect(await live()).toEqual([other.artifact.artifactId]);
  });

  it('removes a creation that stopped before the first version or the grant', async () => {
    const ungranted = await create('no grant');
    const unfinished = await create('no version');
    await Artifact.updateOne(
      { artifactId: unfinished.artifact.artifactId },
      { $set: { currentVersion: 0 } },
    );
    expect(await methods.deleteUserArtifacts(user)).toBe(2);
    expect(await live()).toEqual([]);
    expect(await grants(ungranted)).toBe(0);
  });

  it('finishes on the next try when it fails halfway', async () => {
    const mine = await create('one');
    await grant(mine, author);
    jest.spyOn(ArtifactVersion, 'deleteMany').mockImplementationOnce(() => {
      throw new Error('down');
    });
    await expect(methods.deleteUserArtifacts(user)).rejects.toThrow('down');
    expect(await live()).toEqual([]);
    expect(await grants(mine)).toBe(1);

    expect(await methods.deleteUserArtifacts(user)).toBe(1);
    expect(await ArtifactVersion.countDocuments()).toBe(0);
    expect(await grants(mine)).toBe(0);
  });

  it('stays inside the tenant it runs in', async () => {
    const inTenant = <T>(tenantId: string, run: () => Promise<T>) =>
      tenantStorage.run({ tenantId }, run);
    await inTenant('a', () => create('a'));
    const b = await inTenant('b', () => create('b'));
    expect(await inTenant('a', () => methods.deleteUserArtifacts(user))).toBe(1);
    expect(await runAsSystem(live)).toEqual([b.artifact.artifactId]);
  });
});

describe('cost of an idle pass', () => {
  const cost = async (query: { explain: (mode: 'executionStats') => unknown }) => {
    const plan = JSON.stringify(await query.explain('executionStats'));
    const read = (name: string) => Number(new RegExp(`"${name}":(\\d+)`).exec(plan)?.[1]);
    return {
      documents: read('totalDocsExamined'),
      keys: read('totalKeysExamined'),
      index: /"indexName":"(\w+)"/.exec(plan)?.[1],
    };
  };
  /** The queries the list methods send, captured so the test cannot drift from them. */
  async function passes() {
    const explained: Promise<Awaited<ReturnType<typeof cost>>>[] = [];
    const exec = mongoose.Query.prototype.exec;
    for (const list of [
      'listDueArtifactBlobs',
      'listDeletedArtifacts',
      'listUncheckedArtifacts',
    ] as const) {
      jest.spyOn(mongoose.Query.prototype, 'exec').mockImplementationOnce(function (
        this: InstanceType<typeof mongoose.Query>,
      ) {
        explained.push(cost(this.clone()));
        return exec.call(this);
      });
      expect(await methods[list](100)).toHaveLength(0);
    }
    return Promise.all(explained);
  }

  it('reads no documents without artifacts, nor with artifacts that need no work', async () => {
    const idle = [
      { documents: 0, keys: 0, index: 'checkAt_1' },
      { documents: 0, keys: 0, index: 'deletingAt_1' },
      { documents: 0, keys: 0, index: 'checkAt_1' },
    ];
    expect(await passes()).toEqual(idle);
    await Promise.all(Array.from({ length: 10 }, () => create('one')));
    await ArtifactBlob.updateMany({}, { $unset: { checkAt: 1 } });
    expect(await passes()).toEqual(idle);
  });
});
