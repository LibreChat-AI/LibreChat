import mongoose from 'mongoose';
import { AsyncLocalStorage } from 'node:async_hooks';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type {
  ArtifactPublication,
  IArtifactVersion,
  ArtifactLimits,
  ArtifactResult,
  IArtifactBlob,
  IArtifact,
} from '~/types/exhibit';
import { createAclEntryMethods } from '~/methods/aclEntry';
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
const methods = createExhibitMethods(mongoose, createAclEntryMethods(mongoose));
const author = new mongoose.Types.ObjectId();

let server: MongoMemoryServer;
let Artifact: mongoose.Model<IArtifact>;
let ArtifactVersion: mongoose.Model<IArtifactVersion>;
let ArtifactBlob: mongoose.Model<IArtifactBlob>;

/** What happens to one call at its database operation number `at`. */
interface Fault {
  at: number;
  /** Whether the operation has run on the server by then. */
  when: 'before' | 'after';
  /** The operation fails. With `dies`, so does every later one, clean-up included. */
  fails?: boolean;
  dies?: boolean;
  /** Runs while the call is held. */
  meanwhile?: () => Promise<unknown>;
  count: number;
}

const faults = new AsyncLocalStorage<Fault>();
const down = new Error('down');

const operations = [
  'findOneAndUpdate',
  'countDocuments',
  'insertMany',
  'updateMany',
  'deleteMany',
  'insertOne',
  'updateOne',
  'findOne',
] as const;

/** Every operation a call sends goes through here. Calls outside `faults` are left alone. */
function watch(): void {
  const prototype: object = mongoose.mongo.Collection.prototype;
  for (const name of operations) {
    const original: (...args: unknown[]) => unknown = Reflect.get(prototype, name);
    Reflect.set(prototype, name, async function (this: unknown, ...args: unknown[]) {
      const fault = faults.getStore();
      const at = fault ? fault.count++ : -1;
      if (fault?.dies && at > fault.at) {
        throw down;
      }
      if (!fault || at !== fault.at) {
        return original.apply(this, args);
      }
      const result = fault.when === 'after' ? await original.apply(this, args) : undefined;
      await faults.exit(async () => fault.meanwhile?.());
      if (fault.fails || fault.dies) {
        throw down;
      }
      return fault.when === 'after' ? result : original.apply(this, args);
    });
  }
}

type Call = () => Promise<ArtifactResult<ArtifactPublication>>;

/** Runs `check` once for each operation of `call`, before and after it. Returns how many there were. */
async function atEveryStep(
  prepare: () => Promise<Call>,
  fault: Pick<Fault, 'fails' | 'dies'>,
  check: (
    run: (
      meanwhile?: () => Promise<unknown>,
    ) => Promise<ArtifactResult<ArtifactPublication> | null>,
    call: Call,
    step: string,
  ) => Promise<void>,
): Promise<number> {
  for (let at = 0; ; at++) {
    for (const when of ['before', 'after'] as const) {
      await clear();
      const call = await prepare();
      const state: Fault = { ...fault, at, when, count: 0 };
      await check(
        (meanwhile) =>
          faults.run({ ...state, meanwhile }, async () => {
            const store = faults.getStore();
            const result = await call().catch((error) => {
              if (error !== down) {
                throw error;
              }
              return null;
            });
            state.count = store?.count ?? 0;
            return result;
          }),
        call,
        `${when} operation ${at}`,
      );
      if (state.count <= at) {
        return at;
      }
    }
  }
}

const clear = () =>
  Promise.all([
    Artifact.deleteMany({}),
    ArtifactVersion.deleteMany({}),
    ArtifactBlob.deleteMany({}),
  ]);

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
  watch();
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

afterEach(clear);

const creating =
  (callKey?: string): Call =>
  () =>
    methods.createArtifact(
      {
        author,
        title: 'Report',
        kind: 'document',
        files: [{ path: 'a.md', content: 'one' }],
        callKey,
      },
      limits,
    );

const publishing =
  (
    artifactId: string,
    baseVersion: number,
    content: string,
    callKey?: string,
    versions = limits.versions,
  ): Call =>
  () =>
    methods.publishArtifact(
      {
        artifactId,
        baseVersion,
        user: author,
        title: content,
        files: [{ path: 'a.md', content }],
        callKey,
      },
      { ...limits, versions },
    );

const prepareCreate = async (): Promise<Call> => creating('call');

const prepareUpdate = async (): Promise<Call> => {
  const created = await creating()();
  if (!created.ok) {
    throw new Error(created.error.code);
  }
  return publishing(created.value.artifact.artifactId, 1, 'two', 'call');
};

/** The call made one version, it is live, its content is there, and the one before is still listed. */
async function expectOneVersion(step: string, content: string): Promise<void> {
  const artifacts = await Artifact.find().lean();
  expect([step, artifacts.length]).toEqual([step, 1]);
  const rows = await ArtifactVersion.find({ 'call.key': 'call' }).lean();
  expect([step, rows.map((row) => row.number)]).toEqual([step, [artifacts[0].currentVersion]]);
  const snapshot = await methods.getArtifactSnapshot(artifacts[0].artifactId);
  const blob =
    snapshot &&
    (await methods.getArtifactBlob(snapshot.artifact.artifactId, snapshot.version.files[0].blobId));
  expect([step, blob?.state, blob?.content]).toEqual([step, 'ready', content]);
  const listed = await methods.listArtifactVersions(artifacts[0]);
  expect([step, listed.versions.length]).toEqual([step, content === 'two' ? 2 : 1]);
}

describe.each([
  ['createArtifact', prepareCreate, 'one'],
  ['publishArtifact', prepareUpdate, 'two'],
] as const)('%s with a call key', (_name, prepare, content) => {
  it('returns the same version when it is repeated', async () => {
    const call = await prepare();
    const first = await call();
    const second = await call();
    if (!first.ok || !second.ok) {
      throw new Error('Expected success');
    }
    expect(first.value.replayed).toBeUndefined();
    expect(second.value.replayed).toBe(true);
    expect(second.value.version).toEqual(first.value.version);
    await expectOneVersion('repeated', content);
  });

  it('finishes what a server left that died at any step', async () => {
    const steps = await atEveryStep(prepare, { dies: true }, async (run, call, step) => {
      await run();
      const retried = await call();
      expect([step, retried.ok]).toEqual([step, true]);
      await expectOneVersion(step, content);
    });
    expect(steps).toBeGreaterThan(5);
  });

  it('makes one version when the same call runs on two servers', async () => {
    const steps = await atEveryStep(prepare, {}, async (run, call, step) => {
      let twin: ArtifactResult<ArtifactPublication> | undefined;
      const held = await run(async () => {
        twin = await call();
      });
      expect([step, held?.ok]).toEqual([step, true]);
      if (twin) {
        expect([step, twin.ok]).toEqual([step, true]);
      }
      await expectOneVersion(step, content);
    });
    expect(steps).toBeGreaterThan(5);
  });

  it('leaves alone what the other server finished when this one fails', async () => {
    const steps = await atEveryStep(prepare, { fails: true }, async (run, call, step) => {
      let twin: ArtifactResult<ArtifactPublication> | undefined;
      await run(async () => {
        twin = await call();
      });
      if (twin) {
        expect([step, twin.ok]).toEqual([step, true]);
      }
      await expectOneVersion(step, content);
    });
    expect(steps).toBeGreaterThan(5);
  });
});

describe('a repeated publish', () => {
  it('succeeds whichever single operation failed the first time', async () => {
    const steps = await atEveryStep(prepareUpdate, { fails: true }, async (run, call, step) => {
      await run();
      const retried = await call();
      expect([step, retried.ok]).toEqual([step, true]);
      await expectOneVersion(step, 'two');
    });
    expect(steps).toBeGreaterThan(5);
  });

  it('keeps the version before readable when the first call never flagged it', async () => {
    let left = 0;
    await atEveryStep(prepareUpdate, { dies: true }, async (run, call, step) => {
      await run();
      const isLeft = await ArtifactVersion.exists({ 'call.key': 'call' });
      if (!isLeft || (await Artifact.findOne().lean())?.currentVersion !== 1) {
        return;
      }
      left += 1;
      /** The flag is written beside the row, and that write can be the one that was lost. */
      await ArtifactVersion.updateOne({ number: 1 }, { $set: { published: false } });
      expect([step, (await call()).ok]).toEqual([step, true]);
      await expectOneVersion(step, 'two');
    });
    expect(left).toBeGreaterThan(0);
  });

  it('does not undo what another writer published in the meantime', async () => {
    const steps = await atEveryStep(prepareUpdate, { dies: true }, async (run, call, step) => {
      await run();
      const before = await Artifact.findOne().lean();
      if (!before || before.currentVersion !== 1) {
        return;
      }
      const other = await publishing(before.artifactId, 1, 'other')();
      expect([step, other.ok]).toEqual([step, true]);
      const retried = await call();
      expect([step, retried.ok || retried.error.code]).toEqual([step, 'version_conflict']);
      const after = await methods.getArtifactSnapshot(before.artifactId);
      const blob =
        after && (await methods.getArtifactBlob(before.artifactId, after.version.files[0].blobId));
      expect([step, after?.artifact.title, blob?.content]).toEqual([step, 'other', 'other']);
    });
    expect(steps).toBeGreaterThan(5);
  });

  it('does not undo a version that took its number first and became live last', async () => {
    let left = 0;
    for (let at = 0; at < 12; at++) {
      await clear();
      const call = await prepareUpdate();
      const artifact = await Artifact.findOne().lean();
      const other = publishing(artifact?.artifactId ?? '', 1, 'other');
      /** The other writer has its number. This call takes the next one and dies at step `at`. */
      const reserved: Fault = {
        at: 3,
        when: 'after',
        count: 0,
        meanwhile: () =>
          faults.run({ at, when: 'before', dies: true, count: 0 }, call).catch(() => null),
      };
      const result = await faults.run(reserved, other);
      const row = await ArtifactVersion.findOne({ 'call.key': 'call' }).lean();
      if (!result.ok || !row) {
        continue;
      }
      left += 1;
      expect([at, result.value.version.number, row.number]).toEqual([at, 2, 3]);
      const retried = await call();
      expect([at, retried.ok || retried.error.code]).toEqual([at, 'version_conflict']);
      expect((await Artifact.findOne().lean())?.currentVersion).toBe(2);
    }
    expect(left).toBeGreaterThan(0);
  });

  it('finds its version after later ones, and after its base is gone', async () => {
    const call = await prepareUpdate();
    const first = await call();
    if (!first.ok) {
      throw new Error('Expected success');
    }
    const { artifactId } = first.value.artifact;
    await publishing(artifactId, 2, 'three')();
    await ArtifactVersion.deleteOne({ artifactId, number: 1 });
    expect(await call()).toMatchObject({
      ok: true,
      value: { replayed: true, version: { number: 2 }, artifact: { currentVersion: 3 } },
    });
  });

  it('changes nothing when its version has been pruned', async () => {
    const call = await prepareUpdate();
    await call();
    const artifactId = (await Artifact.findOne().lean())?.artifactId ?? '';
    await publishing(artifactId, 2, 'three', undefined, 1)();
    expect(await ArtifactVersion.exists({ 'call.key': 'call' })).toBeNull();
    expect(await call()).toMatchObject({
      ok: false,
      error: { code: 'version_conflict', current: { version: { number: 3 } } },
    });
    expect((await Artifact.findOne().lean())?.currentVersion).toBe(3);
  });

  it('keeps calls of different keys apart', async () => {
    const created = await creating('call')();
    if (!created.ok) {
      throw new Error('Expected success');
    }
    const { artifactId } = created.value.artifact;
    expect(await publishing(artifactId, 1, 'two', 'a')()).toMatchObject({ ok: true });
    expect(await publishing(artifactId, 1, 'three', 'b')()).toMatchObject({
      ok: false,
      error: { code: 'version_conflict' },
    });
    expect(await publishing(artifactId, 2, 'three', 'b')()).toMatchObject({
      ok: true,
      value: { version: { number: 3 } },
    });
  });
});

describe('a repeated create', () => {
  it('returns the live version when its own has been pruned, and changes nothing', async () => {
    const created = await creating('call')();
    if (!created.ok) {
      throw new Error('Expected success');
    }
    const { artifactId } = created.value.artifact;
    await publishing(artifactId, 1, 'two', undefined, 1)();
    expect(await ArtifactVersion.exists({ 'call.key': 'call' })).toBeNull();
    expect(await creating('call')()).toMatchObject({
      ok: true,
      value: { replayed: true, version: { number: 2 }, artifact: { title: 'two' } },
    });
    expect((await Artifact.findOne().lean())?.currentVersion).toBe(2);
    expect(await ArtifactVersion.countDocuments()).toBe(1);
  });

  it('does not bring back an artifact that was deleted', async () => {
    const created = await creating('call')();
    if (!created.ok) {
      throw new Error('Expected success');
    }
    await methods.tombstoneArtifact(created.value.artifact.artifactId);
    expect(await creating('call')()).toEqual({ ok: false, error: { code: 'not_found' } });
  });

  it('succeeds whichever single operation failed the first time', async () => {
    const steps = await atEveryStep(prepareCreate, { fails: true }, async (run, call, step) => {
      const first = await run();
      const row = await Artifact.findOne().lean();
      const retried = await call();
      expect([step, retried.ok || retried.error.code]).toEqual([step, true]);
      if (first === null && row) {
        /** Not shown to anyone, and left for the sweep in case nobody tries again. */
        expect([step, row.currentVersion, !!row.checkAt]).toEqual([step, 0, true]);
      }
      await expectOneVersion(step, 'one');
    });
    expect(steps).toBeGreaterThan(5);
  });
});
