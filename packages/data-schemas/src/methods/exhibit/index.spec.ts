import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { PrincipalType, ResourceType } from 'librechat-data-provider';
import type {
  PublishArtifactInput,
  ListArtifactsParams,
  ArtifactSnapshot,
  IArtifactVersion,
  ArtifactLimits,
  ArtifactResult,
  IArtifactBlob,
  IArtifact,
} from '~/types/exhibit';
import { BLOB_LEASE_MS, BLOB_RECHECK_MS, WRITER_LIMIT_MS } from './publish';
import { createAclEntryMethods } from '~/methods/aclEntry';
import { tenantStorage } from '~/config/tenantContext';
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

const methods = createExhibitMethods(mongoose, createAclEntryMethods(mongoose));
const author = new mongoose.Types.ObjectId();
const other = new mongoose.Types.ObjectId();
const down = new Error('down');

let server: MongoMemoryServer;
let Artifact: mongoose.Model<IArtifact>;
let ArtifactVersion: mongoose.Model<IArtifactVersion>;
let ArtifactBlob: mongoose.Model<IArtifactBlob>;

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
  await Promise.all([
    Artifact.deleteMany({}),
    ArtifactVersion.deleteMany({}),
    ArtifactBlob.deleteMany({}),
  ]);
});

/** Stands in for a query whose round trip fails before reaching the server. */
function fails(): never {
  throw down;
}

type AnyQuery = mongoose.Query<unknown, unknown> & { op?: string };

/** Replaces the next query that matches; `run` sends the original one. */
function intercept(
  matches: (query: AnyQuery) => boolean,
  action: (run: () => Promise<unknown>) => Promise<unknown>,
): void {
  const exec = mongoose.Query.prototype.exec;
  let done = false;
  jest.spyOn(mongoose.Query.prototype, 'exec').mockImplementation(async function (this: AnyQuery) {
    if (done || !matches(this)) {
      return exec.call(this);
    }
    done = true;
    return action(() => exec.call(this));
  });
}

const movesPointer = (query: AnyQuery): boolean =>
  query.op === 'findOneAndUpdate' && query.get('currentVersion') !== undefined;

/** The next pointer move runs `settle` on the server side, then its answer is lost. */
const loseMoveAnswer = (settle?: () => Promise<unknown>): void =>
  intercept(movesPointer, async (run) => {
    await (settle ?? run)();
    throw down;
  });

function unwrap<T>(result: ArtifactResult<T>): T {
  if (!result.ok) {
    throw new Error(`Expected success, got ${result.error.code}`);
  }
  return result.value;
}

async function create(content = 'one', title = 'Report'): Promise<ArtifactSnapshot> {
  return unwrap(
    await methods.createArtifact(
      {
        author,
        title,
        kind: 'html',
        files: [
          { path: 'index.html', content },
          { path: 'data/shared.json', content: '{}' },
        ],
      },
      limits,
    ),
  );
}

const publish = (
  artifactId: string,
  baseVersion: number,
  content: string,
  extra: Partial<PublishArtifactInput> = {},
  overrides: Partial<ArtifactLimits> = {},
): Promise<ArtifactResult<ArtifactSnapshot>> =>
  methods.publishArtifact(
    {
      artifactId,
      baseVersion,
      user: author,
      files: [{ path: 'index.html', content }],
      ...extra,
    },
    { ...limits, ...overrides },
  );

/** Content of every file of a version; throws if any of it is missing. */
async function contents({ artifact, version }: ArtifactSnapshot): Promise<Record<string, string>> {
  const entries = await Promise.all(
    version.files.map(async (file) => {
      const blob = await methods.getArtifactBlob(artifact.artifactId, file.blobId);
      if (blob?.content === undefined) {
        throw new Error(`Lost content of ${file.path}`);
      }
      return [file.path, blob.content];
    }),
  );
  return Object.fromEntries(entries);
}

async function read(artifactId: string, number?: number): Promise<ArtifactSnapshot> {
  const snapshot = await methods.getArtifactSnapshot(artifactId, number);
  if (!snapshot) {
    throw new Error(`No version ${number ?? '(live)'}`);
  }
  return snapshot;
}

const numbers = async (artifactId: string): Promise<number[]> =>
  (await ArtifactVersion.find({ artifactId }).sort({ number: 1 }).lean()).map((row) => row.number);

describe('createArtifact', () => {
  it('stores the artifact with its first version live', async () => {
    const created = await create();
    expect(created.artifact.artifactId).toMatch(/^artifact_/);
    expect(created.artifact).toMatchObject({ title: 'Report', currentVersion: 1, revision: 1 });
    expect(created.version).toMatchObject({
      number: 1,
      entry: 'index.html',
      fileCount: 2,
      totalSize: 5,
    });
    expect(await contents(created)).toEqual({ 'index.html': 'one', 'data/shared.json': '{}' });
  });

  it('writes nothing when the input is rejected', async () => {
    const result = await methods.createArtifact(
      { author, title: '  ', kind: 'html', files: [{ path: 'index.html', content: 'x' }] },
      limits,
    );
    expect(result).toEqual({ ok: false, error: { code: 'invalid_title' } });
    expect(await Artifact.countDocuments({})).toBe(0);
  });

  it('hides the artifact when the first version cannot be stored', async () => {
    jest.spyOn(ArtifactVersion, 'create').mockRejectedValueOnce(down);
    await expect(create()).rejects.toThrow('down');
    const row = await Artifact.findOne({}).lean();
    expect(row?.deletingAt).toBeInstanceOf(Date);
    expect(row?.title).toBe('');
    expect(await methods.getArtifact(row?.artifactId ?? '')).toBeNull();
  });
});

describe('publishArtifact', () => {
  it('records how a version came about', async () => {
    const { artifact, version } = await create();
    expect(version).not.toHaveProperty('origin');
    const origin = {
      by: 'model' as const,
      model: 'some-model',
      conversationId: 'chat',
      messageId: 'message',
      toolCallId: 'call',
      reason: 'Fix the totals',
    };
    unwrap(await publish(artifact.artifactId, 1, 'two', { origin }));
    const stored = await methods.getArtifactSnapshot(artifact.artifactId, 2);
    expect(stored?.version.origin).toEqual(origin);
  });

  it('refuses a reason that is too long before anything is written', async () => {
    const { artifact } = await create();
    const because = (reason: string) => ({ origin: { by: 'model' as const, reason } });
    const invalid = { ok: false, error: { code: 'invalid_reason' } };
    const before = [await ArtifactVersion.countDocuments(), await ArtifactBlob.countDocuments()];
    const long = because('x'.repeat(201));
    expect(await publish(artifact.artifactId, 1, 'new', long)).toEqual(invalid);
    const files = [{ path: 'index.html', content: 'new' }];
    expect(
      await methods.createArtifact({ author, title: 'New', kind: 'html', files, ...long }, limits),
    ).toEqual(invalid);
    expect(await Artifact.countDocuments()).toBe(1);
    expect([await ArtifactVersion.countDocuments(), await ArtifactBlob.countDocuments()]).toEqual(
      before,
    );

    const longest = `  ${'x'.repeat(200)}  `;
    unwrap(await publish(artifact.artifactId, 1, 'two', because(longest)));
    unwrap(await publish(artifact.artifactId, 2, 'three', because('  ')));
    const reasonOf = async (number: number) =>
      (await methods.getArtifactSnapshot(artifact.artifactId, number))?.version.origin;
    expect(await reasonOf(2)).toEqual({ by: 'model', reason: longest.trim() });
    expect(await reasonOf(3)).toEqual({ by: 'model' });
  });

  it('carries unchanged files over and keeps the previous version readable', async () => {
    const { artifact } = await create();
    const second = unwrap(
      await publish(artifact.artifactId, 1, '', {
        files: [
          { path: 'index.html', content: 'two' },
          { path: 'app.js', content: 'run()' },
        ],
        title: 'Renamed',
      }),
    );
    expect(second.artifact).toMatchObject({ currentVersion: 2, title: 'Renamed', revision: 2 });
    expect(await contents(second)).toEqual({
      'index.html': 'two',
      'app.js': 'run()',
      'data/shared.json': '{}',
    });
    const third = unwrap(
      await publish(artifact.artifactId, 2, 'three', { remove: ['data/shared.json'] }),
    );
    expect(await contents(third)).toEqual({ 'index.html': 'three', 'app.js': 'run()' });
    expect(await contents(await read(artifact.artifactId, 1))).toEqual({
      'index.html': 'one',
      'data/shared.json': '{}',
    });
  });

  it('stores identical content once across versions and paths', async () => {
    const { artifact } = await create();
    unwrap(
      await publish(artifact.artifactId, 1, '', {
        files: [
          { path: 'index.html', content: 'one' },
          { path: 'copy.html', content: 'one' },
        ],
      }),
    );
    expect(await ArtifactBlob.countDocuments({})).toBe(2);
  });

  it('spends a fixed number of round trips however many files change', async () => {
    const { artifact } = await create();
    const commands: string[] = [];
    mongoose.set('debug', (_collection: string, method: string) => commands.push(method));
    try {
      const files = Array.from({ length: 50 }, (_, i) => ({ path: `${i}.txt`, content: `${i}` }));
      unwrap(await publish(artifact.artifactId, 1, '', { files }));
    } finally {
      mongoose.set('debug', false);
    }
    /** Other models may still be building indexes in the background. */
    expect(commands.filter((method) => method !== 'createIndex')).toHaveLength(10);
  });

  it('does not reuse content across artifacts', async () => {
    await create();
    await create();
    expect(await ArtifactBlob.countDocuments({})).toBe(4);
  });

  it('rejects a stale writer with the live version and writes nothing', async () => {
    const { artifact } = await create();
    unwrap(await publish(artifact.artifactId, 1, 'two'));
    expect(await publish(artifact.artifactId, 1, 'stale')).toMatchObject({
      ok: false,
      error: { code: 'version_conflict', current: { version: { number: 2 } } },
    });
    expect(await numbers(artifact.artifactId)).toEqual([1, 2]);
    expect(await ArtifactBlob.countDocuments({})).toBe(3);
  });

  it('lets exactly one of several parallel writers win', async () => {
    const { artifact } = await create();
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => publish(artifact.artifactId, 1, `writer ${i}`)),
    );
    const codes = results.map((result) => (result.ok ? 'won' : result.error.code)).sort();
    expect(codes).toEqual([...Array(7).fill('version_conflict'), 'won']);
    const current = await read(artifact.artifactId);
    expect(await numbers(artifact.artifactId)).toEqual([1, current.version.number]);
    const winner = results.findIndex((result) => result.ok);
    expect((await contents(current))['index.html']).toBe(`writer ${winner}`);
  });

  it('loses no update when racing writers retry', async () => {
    const { artifact } = await create();
    const writer = async (name: string) => {
      for (let done = 0; done < 5; ) {
        const { version } = await read(artifact.artifactId);
        const path = `${name}-${done}.txt`;
        const files = [{ path, content: path }];
        const result = await publish(artifact.artifactId, version.number, '', { files });
        done += result.ok ? 1 : 0;
      }
    };
    await Promise.all(['a', 'b', 'c'].map(writer));
    const final = await contents(await read(artifact.artifactId));
    expect(Object.keys(final)).toHaveLength(2 + 15);
  });

  it('does not treat a rename as a conflict', async () => {
    const { artifact } = await create();
    const { artifactId } = artifact;
    unwrap(await methods.updateArtifact({ artifactId, expectedRevision: 1, title: 'Other' }));
    const result = unwrap(await publish(artifactId, 1, 'two'));
    expect(result.artifact).toMatchObject({ title: 'Other', currentVersion: 2 });
  });

  it.each<[string, () => void]>([
    [
      'reserving a number',
      () => jest.spyOn(Artifact, 'findOneAndUpdate').mockImplementationOnce(fails),
    ],
    ['storing content', () => jest.spyOn(ArtifactBlob, 'insertMany').mockRejectedValueOnce(down)],
    ['inserting the row', () => jest.spyOn(ArtifactVersion, 'create').mockRejectedValueOnce(down)],
    [
      'marking the base',
      () => jest.spyOn(ArtifactVersion, 'updateOne').mockImplementationOnce(fails),
    ],
    ['moving the pointer', () => intercept(movesPointer, async () => fails())],
  ])('is not blocked by an earlier writer that died while %s', async (_step, crash) => {
    const { artifact } = await create();
    crash();
    await expect(publish(artifact.artifactId, 1, 'lost')).rejects.toThrow('down');
    expect(await read(artifact.artifactId)).toMatchObject({ version: { number: 1 } });

    const next = unwrap(await publish(artifact.artifactId, 1, 'next'));
    expect((await contents(next))['index.html']).toBe('next');
    expect(await numbers(artifact.artifactId)).toEqual([1, next.version.number]);
  });

  it('never shows the row of a writer that died', async () => {
    const { artifact } = await create();
    intercept(movesPointer, async () => fails());
    await expect(publish(artifact.artifactId, 1, 'lost')).rejects.toThrow('down');
    expect(await numbers(artifact.artifactId)).toEqual([1, 2]);

    const current = await read(artifact.artifactId);
    expect(await methods.getArtifactVersion(current.artifact, 2)).toBeNull();
    expect(await methods.getArtifactSnapshot(artifact.artifactId, 2)).toBeNull();
    expect((await methods.listArtifactVersions(current.artifact)).versions).toHaveLength(1);
    expect(await publish(artifact.artifactId, 1, 'x', { from: 2 })).toEqual({
      ok: false,
      error: { code: 'version_not_found' },
    });
  });

  it('reports success when the move landed but its answer was lost', async () => {
    const { artifact } = await create();
    loseMoveAnswer();
    expect(unwrap(await publish(artifact.artifactId, 1, 'two')).version.number).toBe(2);
    expect((await contents(await read(artifact.artifactId)))['index.html']).toBe('two');
  });

  it('reports success when the answer was lost and a later version is already live', async () => {
    const { artifact } = await create();
    loseMoveAnswer(async () => {
      await Artifact.updateOne(
        { artifactId: artifact.artifactId },
        { $set: { currentVersion: 2 } },
      );
      unwrap(await publish(artifact.artifactId, 2, 'three'));
    });
    expect(unwrap(await publish(artifact.artifactId, 1, 'two')).version.number).toBe(2);
    expect(await read(artifact.artifactId)).toMatchObject({ version: { number: 3 } });
  });

  it('reports a conflict when the answer was lost and another writer had won', async () => {
    const { artifact } = await create();
    loseMoveAnswer(async () => {
      /** The winner's cleanup fails, so the losing row is still there to be read. */
      jest.spyOn(ArtifactVersion, 'exists').mockImplementationOnce(fails);
      unwrap(await publish(artifact.artifactId, 1, 'rival'));
    });
    expect(await publish(artifact.artifactId, 1, 'late')).toMatchObject({
      ok: false,
      error: { code: 'version_conflict', current: { version: { number: 3 } } },
    });
    expect(await numbers(artifact.artifactId)).toEqual([1, 3]);
    expect((await contents(await read(artifact.artifactId)))['index.html']).toBe('rival');
  });

  it('claims no conflict when the answer was lost and the version is already pruned', async () => {
    const { artifact } = await create();
    const { artifactId } = artifact;
    loseMoveAnswer(async () => {
      await Artifact.updateOne({ artifactId }, { $set: { currentVersion: 2 } });
      unwrap(await publish(artifactId, 2, 'three', {}, { versions: 1 }));
    });
    await expect(publish(artifactId, 1, 'two')).rejects.toThrow('down');
    expect(await numbers(artifactId)).toEqual([3]);
  });

  it('claims no outcome when the answer was lost and a winner removed the losing row', async () => {
    const { artifact } = await create();
    loseMoveAnswer(async () => unwrap(await publish(artifact.artifactId, 1, 'rival')));
    await expect(publish(artifact.artifactId, 1, 'late')).rejects.toThrow('down');
    expect(await numbers(artifact.artifactId)).toEqual([1, 3]);
    expect((await contents(await read(artifact.artifactId)))['index.html']).toBe('rival');
  });

  it('keeps the new version when cleanup after it fails', async () => {
    const { artifact } = await create();
    jest.spyOn(ArtifactVersion, 'exists').mockImplementationOnce(fails);
    expect(unwrap(await publish(artifact.artifactId, 1, 'two')).version.number).toBe(2);
  });

  it('gives up before its content lease could run out', async () => {
    const { artifact } = await create();
    const start = Date.now();
    jest.spyOn(ArtifactBlob, 'insertMany').mockImplementationOnce(async () => {
      jest.spyOn(Date, 'now').mockReturnValue(start + WRITER_LIMIT_MS + 60_000);
      return [];
    });
    await expect(publish(artifact.artifactId, 1, 'slow')).rejects.toThrow('too long');
    expect(await numbers(artifact.artifactId)).toEqual([1]);
  });

  it('refuses a tombstoned artifact, even from a writer already under way', async () => {
    const { artifact } = await create();
    const updateOne = ArtifactVersion.updateOne.bind(ArtifactVersion);
    jest.spyOn(ArtifactVersion, 'updateOne').mockImplementationOnce((...args) => {
      const query = updateOne(...args);
      const run = query.exec.bind(query);
      query.exec = async () => {
        await methods.tombstoneArtifact(artifact.artifactId);
        return run();
      };
      return query;
    });
    const gone = { ok: false, error: { code: 'not_found' } };
    expect(await publish(artifact.artifactId, 1, 'two')).toEqual(gone);
    expect(await publish(artifact.artifactId, 1, 'two')).toEqual(gone);
    expect(await numbers(artifact.artifactId)).toEqual([1]);
  });
});

describe('restoring and pruning', () => {
  const chain = async (count: number, keep = 200): Promise<string> => {
    const { artifact } = await create('v1');
    for (let n = 1; n < count; n++) {
      unwrap(await publish(artifact.artifactId, n, `v${n + 1}`, {}, { versions: keep }));
    }
    return artifact.artifactId;
  };

  it('restores an older version as a new one', async () => {
    const artifactId = await chain(3);
    const restored = unwrap(await publish(artifactId, 3, '', { from: 1, files: [] }));
    expect(restored.version.number).toBe(4);
    expect((await contents(restored))['index.html']).toBe('v1');
  });

  /** Each entry is a query of version 4's cleanup before which version 5 is published in full. */
  it.each([
    ['looks for abandoned rows', 'findOne', false],
    ['finds the oldest version to keep', 'findOne', true],
    ['drops a version', 'deleteMany', true],
  ])('keeps enough versions when a second cleanup runs before it %s', async (_, op, published) => {
    const artifactId = await chain(3);
    let paused = false;
    intercept(
      (query) => query.op === op && query.getFilter().published === published,
      async (run) => {
        paused = true;
        unwrap(await publish(artifactId, 4, 'v5', {}, { versions: 3 }));
        return run();
      },
    );
    unwrap(await publish(artifactId, 3, 'v4', {}, { versions: 3 }));
    expect(paused).toBe(true);
    expect(await numbers(artifactId)).toEqual([3, 4, 5]);
  });

  it('returns the published version even if the next publish has already pruned it', async () => {
    const artifactId = await chain(1);
    intercept(movesPointer, async (run) => {
      const moved = await run();
      unwrap(await publish(artifactId, 2, 'v3', {}, { versions: 1 }));
      return moved;
    });
    const { artifact, version } = unwrap(await publish(artifactId, 1, 'v2', {}, { versions: 1 }));
    expect(artifact.currentVersion).toBe(2);
    expect(version).toMatchObject({ number: 2, entry: 'index.html', files: expect.any(Array) });
    expect(await numbers(artifactId)).toEqual([3]);
  });

  it('reads the new live version when the old one is pruned between two reads', async () => {
    const artifactId = await chain(1);
    intercept(
      (query) => query.op === 'findOne' && query.getFilter().number === 1,
      async (run) => {
        unwrap(await publish(artifactId, 1, 'v2', {}, { versions: 1 }));
        return run();
      },
    );
    expect(await read(artifactId)).toMatchObject({
      artifact: { currentVersion: 2 },
      version: { number: 2 },
    });
  });

  it('reads a version that is replaced while it is being read', async () => {
    const artifactId = await chain(1);
    intercept(
      (query) => query.op === 'findOne' && query.getFilter().currentVersion !== undefined,
      async (run) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        unwrap(await publish(artifactId, 1, 'v2'));
        return run();
      },
    );
    expect(await read(artifactId, 1)).toMatchObject({
      artifact: { currentVersion: 2 },
      version: { number: 1 },
    });
  });

  it('leaves a version whose label is cleared during cleanup to the next one', async () => {
    const artifactId = await chain(2);
    unwrap(await methods.labelArtifactVersion({ artifactId, number: 1, label: 'kept' }, limits));
    intercept(
      (query) => query.op === 'deleteMany',
      async (run) => {
        await methods.labelArtifactVersion({ artifactId, number: 1, label: null }, limits);
        return run();
      },
    );
    unwrap(await publish(artifactId, 2, 'v3', {}, { versions: 1 }));
    expect(await numbers(artifactId)).toEqual([1, 3]);
    unwrap(await publish(artifactId, 3, 'v4', {}, { versions: 1 }));
    expect(await numbers(artifactId)).toEqual([4]);
  });

  it('keeps the newest versions and every labelled one', async () => {
    const artifactId = await chain(2);
    unwrap(await methods.labelArtifactVersion({ artifactId, number: 1, label: 'first' }, limits));
    for (let n = 2; n < 6; n++) {
      unwrap(await publish(artifactId, n, `v${n + 1}`, {}, { versions: 3 }));
    }
    expect(await numbers(artifactId)).toEqual([1, 4, 5, 6]);
    for (const number of [1, 4, 5, 6]) {
      expect((await contents(await read(artifactId, number)))['index.html']).toBe(`v${number}`);
    }
  });

  it('never prunes the live version, whatever the limit', async () => {
    const artifactId = await chain(3, 1);
    expect(await numbers(artifactId)).toEqual([3]);
    expect((await contents(await read(artifactId)))['index.html']).toBe('v3');
  });

  it('makes the content of a dropped version due for examination after the delay', async () => {
    const artifactId = await chain(1);
    await ArtifactBlob.updateMany({}, { $unset: { checkAt: 1 } });
    const before = Date.now();
    unwrap(await publish(artifactId, 1, 'v2', {}, { versions: 1 }));
    const dropped = await ArtifactBlob.findOne({ content: 'v1' }).lean();
    expect(dropped?.checkAt?.getTime()).toBeGreaterThanOrEqual(before + BLOB_RECHECK_MS);
  });

  it('leases restored and reused content before referring to it', async () => {
    const artifactId = await chain(3);
    await ArtifactBlob.updateMany({}, { $unset: { checkAt: 1 } });
    const before = Date.now();
    const files = [{ path: 'again.html', content: 'v2' }];
    unwrap(await publish(artifactId, 3, '', { from: 1, files }));
    const blobs = await ArtifactBlob.find({ content: { $in: ['v1', 'v2'] } }).lean();
    expect(blobs).toHaveLength(2);
    for (const blob of blobs) {
      expect(blob.checkAt?.getTime()).toBeGreaterThanOrEqual(before + BLOB_LEASE_MS);
    }
  });

  it.each(['condemned', 'doomed'] as const)('never refers to %s content', async (state) => {
    const artifactId = await chain(2);
    await ArtifactBlob.updateMany({ content: 'v1' }, { $set: { state } });
    expect(await publish(artifactId, 2, '', { from: 1, files: [] })).toEqual({
      ok: false,
      error: { code: 'version_not_found' },
    });
    const copied = unwrap(await publish(artifactId, 2, 'v1'));
    expect((await contents(copied))['index.html']).toBe('v1');
    expect(await ArtifactBlob.countDocuments({ content: 'v1', state: 'ready' })).toBe(1);
  });

  it('waits for content under examination to be released', async () => {
    const artifactId = await chain(2);
    await ArtifactBlob.updateMany({ content: 'v1' }, { $set: { state: 'condemned' } });
    const updateMany = ArtifactBlob.updateMany.bind(ArtifactBlob);
    jest.spyOn(ArtifactBlob, 'updateMany').mockImplementationOnce((...args) => {
      const query = updateMany(...args);
      const run = query.exec.bind(query);
      query.exec = async () => {
        const result = await run();
        await updateMany({ content: 'v1' }, { $set: { state: 'ready' } });
        return result;
      };
      return query;
    });
    const restored = unwrap(await publish(artifactId, 2, '', { from: 1, files: [] }));
    expect((await contents(restored))['index.html']).toBe('v1');
  });

  it('can answer the checks after each publish from the index alone', async () => {
    const artifactId = await chain(4);
    const plan = await ArtifactVersion.collection
      .find(
        { artifactId, published: true, number: { $lt: 4 } },
        { projection: { _id: 0, number: 1 } },
      )
      .explain('executionStats');
    expect(plan.executionStats).toMatchObject({ totalDocsExamined: 0, nReturned: 3 });
  });
});

describe('limits and input', () => {
  const file = (path: string, content = 'x') => ({ path, content });

  it.each([
    ['../up.html'],
    ['/abs.html'],
    ['a//b.html'],
    ['a/./b.html'],
    ['a\\b.html'],
    ['a\u0000b.html'],
    ['x'.repeat(501)],
    [''],
  ])('rejects the path %j', async (path) => {
    const { artifact } = await create();
    expect(await publish(artifact.artifactId, 1, '', { files: [file(path)] })).toEqual({
      ok: false,
      error: { code: 'invalid_path', path },
    });
  });

  it('rejects paths that differ only by case or Unicode form', async () => {
    const { artifact } = await create();
    const id = artifact.artifactId;
    const duplicate = { ok: false, error: { code: 'duplicate_path' } };
    expect(await publish(id, 1, '', { files: [file('INDEX.html')] })).toMatchObject(duplicate);
    expect(await publish(id, 1, '', { files: [file('é.txt'), file('é.txt')] })).toMatchObject(
      duplicate,
    );
    const replaced = await publish(id, 1, '', {
      files: [file('INDEX.html')],
      remove: ['index.html'],
      entry: 'INDEX.html',
    });
    expect(unwrap(replaced).version.entry).toBe('INDEX.html');
  });

  it.each<[string, Partial<ArtifactLimits>, string[], string | null]>([
    ['file size at the limit', { fileSize: 4 }, ['1234'], null],
    ['file size over the limit', { fileSize: 4 }, ['12345'], 'file_too_large'],
    ['size in bytes, not characters', { fileSize: 4 }, ['€€'], 'file_too_large'],
    ['version size at the limit', { versionSize: 9 }, ['1234', '123'], null],
    ['version size over the limit', { versionSize: 9 }, ['1234', '1234'], 'version_too_large'],
    ['file count at the limit', { files: 3 }, ['1', '2'], null],
    ['file count over the limit', { files: 3 }, ['1', '2', '3'], 'too_many_files'],
  ])('checks %s', async (_name, overrides, texts, code) => {
    const { artifact } = await create();
    const files = texts.map((text, i) => file(i === 0 ? 'index.html' : `${i}.txt`, text));
    const result = await publish(artifact.artifactId, 1, '', { files }, overrides);
    expect(result.ok ? null : result.error.code).toBe(code);
  });

  it('lets a file outlive a lowered size limit until it is changed', async () => {
    const { artifact } = await create('12345');
    const id = artifact.artifactId;
    const lowered = { fileSize: 4 };
    const other = unwrap(await publish(id, 1, '', { files: [file('b.txt')] }, lowered));
    expect((await contents(other))['index.html']).toBe('12345');
    unwrap(await publish(id, 2, '', { from: 1, files: [] }, lowered));
    expect(await publish(id, 3, '54321', {}, lowered)).toMatchObject({
      error: { code: 'file_too_large', path: 'index.html' },
    });
  });

  it('refuses content too large to store inline', async () => {
    const { artifact } = await create();
    const largest = 'x'.repeat(INLINE_CONTENT_MAX_BYTES);
    unwrap(await publish(artifact.artifactId, 1, largest));
    expect(await publish(artifact.artifactId, 2, `${largest}x`)).toMatchObject({
      error: { code: 'file_too_large' },
    });
  });

  it('refuses an empty version, an unknown removal and an unknown entry', async () => {
    const { artifact } = await create();
    const id = artifact.artifactId;
    const all = ['index.html', 'data/shared.json'];
    expect(await publish(id, 1, '', { files: [], remove: all })).toMatchObject({
      error: { code: 'no_files' },
    });
    expect(await publish(id, 1, '', { remove: ['nope.txt'] })).toMatchObject({
      error: { code: 'file_not_found', path: 'nope.txt' },
    });
    expect(await publish(id, 1, '', { entry: 'nope.txt' })).toMatchObject({
      error: { code: 'entry_not_found', path: 'nope.txt' },
    });
  });

  it('chooses the entry: requested, then inherited, then the obvious one', async () => {
    const { artifact } = await create();
    const id = artifact.artifactId;
    const second = unwrap(await publish(id, 1, 'x', { entry: 'data/shared.json' }));
    expect(second.version.entry).toBe('data/shared.json');
    const third = unwrap(await publish(id, 2, 'y'));
    expect(third.version.entry).toBe('data/shared.json');
    const fourth = unwrap(await publish(id, 3, 'z', { remove: ['data/shared.json'] }));
    expect(fourth.version.entry).toBe('index.html');
    const ambiguous = await methods.createArtifact(
      { author, title: 'Notes', kind: 'document', files: [file('a.md'), file('b.md')] },
      limits,
    );
    expect(ambiguous).toEqual({ ok: false, error: { code: 'entry_required' } });
  });

  it('caps labelled versions on publish and on label', async () => {
    const { artifact } = await create();
    const { artifactId } = artifact;
    const one = { labelled: 1 };
    const full = { ok: false, error: { code: 'too_many_labels' } };
    unwrap(await publish(artifactId, 1, 'two', { label: 'kept' }, one));
    expect(await publish(artifactId, 2, 'three', { label: 'more' }, one)).toEqual(full);
    const label = (number: number, text: string | null) =>
      methods.labelArtifactVersion({ artifactId, number, label: text }, one);
    expect(await label(1, 'more')).toEqual(full);
    expect(unwrap(await label(2, 'renamed')).label).toBe('renamed');
    expect(unwrap(await label(2, null)).label).toBeUndefined();
    expect(unwrap(await label(1, 'more')).label).toBe('more');
    expect(await label(1, ' ')).toEqual({ ok: false, error: { code: 'invalid_label' } });
    expect(await label(7, 'x')).toEqual({ ok: false, error: { code: 'version_not_found' } });
  });

  it('publishes without a label when labels are not allowed', async () => {
    const { artifact } = await create();
    const none = { labelled: 0 };
    unwrap(await publish(artifact.artifactId, 1, 'two', {}, none));
    expect(await publish(artifact.artifactId, 2, 'three', { label: 'x' }, none)).toEqual({
      ok: false,
      error: { code: 'too_many_labels' },
    });
  });

  it('does not count the label of a writer that died', async () => {
    const { artifact } = await create();
    const { artifactId } = artifact;
    const one = { labelled: 1 };
    loseMoveAnswer(async () => undefined);
    await expect(publish(artifactId, 1, 'two', { label: 'lost' }, one)).rejects.toThrow('down');
    expect(await ArtifactVersion.countDocuments({ label: 'lost' })).toBe(1);
    unwrap(await methods.labelArtifactVersion({ artifactId, number: 1, label: 'kept' }, one));
    unwrap(await methods.labelArtifactVersion({ artifactId, number: 1, label: null }, one));
    expect(unwrap(await publish(artifactId, 1, 'two', { label: 'again' }, one)).version.label).toBe(
      'again',
    );
  });
});

describe('getArtifactAudience', () => {
  it('reads the grants of that artifact alone', async () => {
    const acl = createAclEntryMethods(mongoose);
    const [mine, shared] = [(await create()).artifact, (await create()).artifact];
    const grant = (type: PrincipalType, principalId: typeof author | null, id: typeof author) =>
      acl.grantPermission(type, principalId, ResourceType.ARTIFACT, id, 1, author);
    await grant(PrincipalType.USER, author, mine._id);
    await grant(PrincipalType.USER, author, shared._id);
    await grant(PrincipalType.PUBLIC, null, shared._id);
    expect(await methods.getArtifactAudience(mine._id.toString())).toBe('owner');
    expect(await methods.getArtifactAudience(shared._id.toString())).toBe('everyone');
  });
});

describe('metadata', () => {
  it('edits under the expected revision and reports a stale edit', async () => {
    const { artifact } = await create();
    const { artifactId } = artifact;
    const edited = unwrap(
      await methods.updateArtifact({ artifactId, expectedRevision: 1, description: ' Notes ' }),
    );
    expect(edited).toMatchObject({ description: 'Notes', title: 'Report', revision: 2 });
    expect(
      await methods.updateArtifact({ artifactId, expectedRevision: 1, title: 'Stale' }),
    ).toMatchObject({ error: { code: 'revision_conflict', current: { revision: 2 } } });
    const cleared = unwrap(
      await methods.updateArtifact({ artifactId, expectedRevision: 2, description: '' }),
    );
    expect(cleared.description).toBeUndefined();
  });

  it('archives and unarchives, and repeating either changes nothing', async () => {
    const { artifact } = await create();
    const archived = await methods.setArtifactArchived(artifact.artifactId, true);
    expect(archived?.archivedAt).toBeInstanceOf(Date);
    expect(await methods.setArtifactArchived(artifact.artifactId, true)).toEqual(archived);
    const restored = await methods.setArtifactArchived(artifact.artifactId, false);
    expect(restored?.archivedAt).toBeUndefined();
    expect(await methods.setArtifactArchived('artifact_missing', true)).toBeNull();
  });
});

describe('lists', () => {
  it('pages through accessible artifacts, newest first, without gaps or repeats', async () => {
    const created = [];
    for (let i = 0; i < 5; i++) {
      created.push((await create(`${i}`, `Artifact ${i}`)).artifact);
    }
    /** Equal timestamps force the id to break the tie. */
    await Artifact.collection.updateMany({}, { $set: { updatedAt: new Date(1_700_000_000_000) } });
    const accessibleIds = created.slice(0, 4).map((row) => row._id);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await methods.listArtifacts({ accessibleIds, limit: 3, cursor });
      seen.push(...page.artifacts.map((row) => row.title));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(['Artifact 3', 'Artifact 2', 'Artifact 1', 'Artifact 0']);
  });

  it('filters by author and archive state, and hides deleted and unfinished rows', async () => {
    const mine = (await create('a', 'mine')).artifact;
    const archived = (await create('b', 'archived')).artifact;
    const deleted = (await create('c', 'deleted')).artifact;
    const unfinished = (await create('d', 'unfinished')).artifact;
    await methods.setArtifactArchived(archived.artifactId, true);
    await methods.tombstoneArtifact(deleted.artifactId);
    await Artifact.updateOne({ _id: unfinished._id }, { $set: { currentVersion: 0 } });
    const accessibleIds = [mine, archived, deleted, unfinished].map((row) => row._id);
    const titles = async (params: Partial<ListArtifactsParams>) =>
      (await methods.listArtifacts({ accessibleIds, ...params })).artifacts.map((row) => row.title);
    expect(await titles({})).toEqual(['mine']);
    expect(await titles({ archived: true })).toEqual(['archived']);
    expect(await titles({ author })).toEqual(['mine']);
    expect(await titles({ author: other })).toEqual([]);
    expect(await titles({ excludeAuthor: author })).toEqual([]);
    expect(await titles({ author, excludeAuthor: author })).toEqual([]);
    expect(await titles({ author, excludeAuthor: other })).toEqual(await titles({ author }));
    expect(await titles({ accessibleIds: [] })).toEqual([]);
  });

  it('finds a part of a title in any case and takes no pattern from it', async () => {
    const rows = [];
    for (const title of ['Sales Report', 'report (draft)', 'Garden']) {
      rows.push((await create(title, title)).artifact);
    }
    const accessibleIds = rows.map((row) => row._id);
    const find = async (query: string, ids = accessibleIds) =>
      (await methods.listArtifacts({ accessibleIds: ids, query })).artifacts.map((r) => r.title);
    expect(await find(' REPORT ')).toEqual(['report (draft)', 'Sales Report']);
    expect(await find('(draft)')).toEqual(['report (draft)']);
    expect(await find('.*')).toEqual([]);
    expect(await find('  ')).toHaveLength(3);
    expect(await find('report', [rows[0]._id])).toEqual(['Sales Report']);
  });

  describe('of a conversation', () => {
    const origin = { by: 'model' as const, conversationId: 'chat' };
    const list = async (params: Partial<ListArtifactsParams> = {}) => {
      const rows = await Artifact.find().lean();
      return methods.listArtifacts({
        accessibleIds: rows.map((row) => row._id),
        conversationId: 'chat',
        ...params,
      });
    };
    const titles = async (params?: Partial<ListArtifactsParams>) =>
      (await list(params)).artifacts.map((row) => row.title);

    it('finds those with a version made in it, live or replaced since', async () => {
      const [live, replaced, elsewhere] = [
        await create('a', 'live'),
        await create('b', 'replaced'),
        await create('c', 'elsewhere'),
      ];
      unwrap(await publish(live.artifact.artifactId, 1, 'x', { origin }));
      unwrap(await publish(replaced.artifact.artifactId, 1, 'x', { origin }));
      unwrap(await publish(replaced.artifact.artifactId, 2, 'y'));
      const other = { origin: { ...origin, conversationId: 'other' } };
      unwrap(await publish(elsewhere.artifact.artifactId, 1, 'x', other));
      expect(await titles()).toEqual(['replaced', 'live']);
      expect(await titles({ query: 'liv' })).toEqual(['live']);
      expect(await titles({ conversationId: 'none' })).toEqual([]);
      expect(await titles({ accessibleIds: [live.artifact._id] })).toEqual(['live']);
      expect(await titles({ accessibleIds: [elsewhere.artifact._id] })).toEqual([]);
    });

    it('leaves out a version that never became live', async () => {
      const { artifact } = await create('a', 'mine');
      intercept(movesPointer, fails);
      await expect(publish(artifact.artifactId, 1, 'x', { origin })).rejects.toBe(down);
      expect(await ArtifactVersion.countDocuments({ 'origin.conversationId': 'chat' })).toBe(1);
      expect(await titles()).toEqual([]);
    });

    it('pages through all of them', async () => {
      for (let i = 0; i < 5; i++) {
        const { artifact } = await create(`${i}`, `${i}`);
        unwrap(await publish(artifact.artifactId, 1, 'x', { origin }));
      }
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page = await list({ limit: 2, cursor });
        seen.push(...page.artifacts.map((row) => row.title));
        cursor = page.nextCursor;
      } while (cursor);
      expect(seen).toEqual(['4', '3', '2', '1', '0']);
    });
  });

  it('reads several contents in one query, and only of the artifact asked for', async () => {
    const { artifact, version } = await create();
    const foreign = (await create('secret')).version.files[0].blobId;
    const ids = version.files.map((file) => file.blobId);
    const exec = jest.spyOn(mongoose.Query.prototype, 'exec');
    const rows = await methods.getArtifactBlobs(artifact.artifactId, [...ids, foreign]);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(rows.map((row) => row.content).sort()).toEqual(['one', '{}']);
    expect(await methods.getArtifactBlobs(artifact.artifactId, [])).toEqual([]);
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it('pages through versions without their file lists', async () => {
    const { artifact } = await create();
    for (let n = 1; n < 4; n++) {
      unwrap(await publish(artifact.artifactId, n, `v${n + 1}`));
    }
    const current = (await read(artifact.artifactId)).artifact;
    const first = await methods.listArtifactVersions(current, { limit: 3 });
    expect(first.versions.map((row) => row.number)).toEqual([4, 3, 2]);
    expect(first.versions[0]).not.toHaveProperty('files');
    expect(first.nextBefore).toBe(2);
    const rest = await methods.listArtifactVersions(current, { limit: 3, before: 2 });
    expect(rest).toMatchObject({ versions: [{ number: 1 }], nextBefore: null });
  });
});

describe('tenant isolation', () => {
  const as = <T>(tenantId: string, run: () => Promise<T>): Promise<T> =>
    tenantStorage.run({ tenantId }, run);

  it('keeps conversations and contents of tenants apart', async () => {
    const { artifact, version } = await as('a', () => create());
    const origin = { by: 'model' as const, conversationId: 'chat' };
    unwrap(await as('a', () => publish(artifact.artifactId, 1, 'two', { origin })));
    const ids = version.files.map((file) => file.blobId);
    const list = async () =>
      (await methods.listArtifacts({ accessibleIds: [artifact._id], conversationId: 'chat' }))
        .artifacts.length;
    expect(await as('a', list)).toBe(1);
    expect(await as('b', list)).toBe(0);
    const read = () => methods.getArtifactBlobs(artifact.artifactId, ids);
    expect(await as('a', read)).toHaveLength(2);
    expect(await as('b', read)).toEqual([]);
  });

  it('keeps every read and write inside the tenant', async () => {
    const { artifact, version } = await as('a', () => create());
    const { artifactId } = artifact;
    const rows = await Promise.all([
      Artifact.findOne().lean(),
      ArtifactVersion.findOne().lean(),
      ArtifactBlob.findOne().lean(),
    ]);
    expect(rows.map((row) => row?.tenantId)).toEqual(['a', 'a', 'a']);

    await as('b', async () => {
      const gone = { ok: false, error: { code: 'not_found' } };
      expect(await methods.getArtifact(artifactId)).toBeNull();
      expect(await methods.getArtifactSnapshot(artifactId, 1)).toBeNull();
      expect(await methods.getArtifactVersion(artifact, 1)).toBeNull();
      expect(await methods.getArtifactBlob(artifactId, version.files[0].blobId)).toBeNull();
      expect((await methods.listArtifactVersions(artifact)).versions).toEqual([]);
      const listed = await methods.listArtifacts({ accessibleIds: [artifact._id] });
      expect(listed.artifacts).toEqual([]);
      expect(await publish(artifactId, 1, 'x')).toEqual(gone);
      expect(await methods.updateArtifact({ artifactId, expectedRevision: 1, title: 'x' })).toEqual(
        gone,
      );
      expect(
        await methods.labelArtifactVersion({ artifactId, number: 1, label: 'x' }, limits),
      ).toEqual({ ok: false, error: { code: 'version_not_found' } });
      expect(await methods.setArtifactArchived(artifactId, true)).toBeNull();
      expect(await methods.tombstoneArtifact(artifactId)).toBeNull();
    });
    expect(await as('a', () => read(artifactId))).toMatchObject({
      artifact: { title: 'Report', currentVersion: 1 },
      version: { number: 1 },
    });
  });
});
