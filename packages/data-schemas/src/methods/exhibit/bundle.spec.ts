import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type {
  PublishArtifactInput,
  ArtifactPublication,
  CreateArtifactInput,
  ArtifactSnapshot,
  IArtifactVersion,
  LeanArtifactBlob,
  ArtifactSources,
  ArtifactLimits,
  ArtifactResult,
  BuildArtifact,
  IArtifactBlob,
  IArtifact,
} from '~/types/exhibit';
import { createAclEntryMethods } from '~/methods/aclEntry';
import { createExhibitMethods } from './index';
import { BLOB_LEASE_MS } from './publish';
import { createModels } from '~/models';
import logger from '~/config/winston';

const limits: ArtifactLimits = {
  fileSize: 1_000,
  versionSize: 5_000,
  files: 3,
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
  build.mockClear();
  await Promise.all([
    Artifact.deleteMany({}),
    ArtifactVersion.deleteMany({}),
    ArtifactBlob.deleteMany({}),
  ]);
});

const contentOf = async (file: ArtifactSources['files'][number]): Promise<string> => {
  if ('load' in file) {
    return String(await file.load());
  }
  if ('content' in file) {
    return String(file.content);
  }
  const blob = await ArtifactBlob.findById(file.blobId).lean<LeanArtifactBlob>();
  return blob?.content ?? '';
};

/** Stands in for the bundler: its script holds all sources, so that a test sees what went in. */
const build = jest.fn<ReturnType<BuildArtifact>, Parameters<BuildArtifact>>(
  async ({ entry, files }) => {
    const sources = await Promise.all(
      files.map(async (file) => `${file.path}=${await contentOf(file)}`),
    );
    return {
      ok: true,
      value: {
        toolchain: 'tools-1',
        files: [
          { path: 'index.html', content: `<script src="index.js">${entry}` },
          { path: 'index.js', content: sources.sort().join(';') },
        ],
      },
    };
  },
);

function unwrap<T>(result: ArtifactResult<T>): T {
  if (!result.ok) {
    throw new Error(`Expected success, got ${result.error.code}`);
  }
  return result.value;
}

const tryCreate = (input: Partial<CreateArtifactInput> = {}, within = limits) =>
  methods.createArtifact(
    {
      author,
      build,
      kind: 'react',
      title: 'Dashboard',
      files: [
        { path: 'App.tsx', content: 'one' },
        { path: 'lib/data.ts', content: 'data' },
      ],
      ...input,
    },
    within,
  );
const create = async (input?: Partial<CreateArtifactInput>) => unwrap(await tryCreate(input));

const tryPublish = (
  { artifact }: ArtifactSnapshot,
  baseVersion: number,
  input: Partial<PublishArtifactInput>,
  within = limits,
) =>
  methods.publishArtifact(
    { artifactId: artifact.artifactId, baseVersion, user: author, build, ...input },
    within,
  );
const publish = async (...args: Parameters<typeof tryPublish>): Promise<ArtifactPublication> =>
  unwrap(await tryPublish(...args));

const app = (content: string) => ({ files: [{ path: 'App.tsx', content }] });
const paths = ({ version }: ArtifactSnapshot, built: boolean): string[] =>
  version.files.filter((file) => (file.built ?? false) === built).map(({ path }) => path);

/** The script that a browser gets for a version. */
async function shown({ artifact, version }: ArtifactSnapshot): Promise<string | undefined> {
  const { artifactId } = artifact;
  const served = await methods.getServedArtifact({ artifactId, version: version.number });
  const script = served?.files.find(({ path }) => path === 'index.js');
  const content = script && (await methods.getServedContent(artifactId, script));
  return content && 'content' in content ? content.content : undefined;
}

describe('built files of a version', () => {
  it('stores them next to the sources and counts them for the size only', async () => {
    const made = await create();
    expect(paths(made, false)).toEqual(['App.tsx', 'lib/data.ts']);
    expect(paths(made, true)).toEqual(['index.html', 'index.js']);
    const { version } = made;
    expect(version).toMatchObject({ entry: 'App.tsx', fileCount: 2, toolchain: 'tools-1' });
    expect(version.totalSize).toBe(version.files.reduce((total, { size }) => total + size, 0));
  });

  it('serves them and never the sources', async () => {
    const { artifact } = await create({
      files: [
        { path: 'App.tsx', content: 'one' },
        { path: 'index.html', content: 'a source' },
      ],
    });
    const served = await methods.getServedArtifact({ artifactId: artifact.artifactId, version: 1 });
    expect(served?.entry).toBe('index.html');
    expect(served?.files.map(({ path }) => path)).toEqual(['index.html', 'index.js']);
    const page = served && (await methods.getServedContent(artifact.artifactId, served.files[0]));
    expect(page).toEqual({ content: '<script src="index.js">App.tsx' });
  });

  it('serves the files of a kind that is not built as they are', async () => {
    const { artifact, version } = await create({
      kind: 'html',
      build: undefined,
      files: [{ path: 'index.html', content: 'page' }],
    });
    const served = await methods.getServedArtifact({ artifactId: artifact.artifactId, version: 1 });
    expect(served?.files.map(({ path }) => path)).toEqual(['index.html']);
    expect(version.toolchain).toBeUndefined();
  });

  it('builds a change from all sources, kept ones included', async () => {
    const made = await create();
    const changed = await publish(made, 1, app('two'));
    expect(await shown(changed)).toBe('App.tsx=two;lib/data.ts=data');
    expect(paths(changed, true)).toEqual(['index.html', 'index.js']);
    const removed = await publish(made, 2, { remove: ['lib/data.ts'] });
    expect(await shown(removed)).toBe('App.tsx=two');
  });

  it('keeps them when no source changes, also from an older version', async () => {
    const made = await create();
    await publish(made, 1, app('two'));
    build.mockClear();
    const renamed = await publish(made, 2, { title: 'Sales' });
    expect(await shown(renamed)).toBe('App.tsx=two;lib/data.ts=data');
    const restored = await publish(made, 3, { from: 1 });
    expect(await shown(restored)).toBe('App.tsx=one;lib/data.ts=data');
    expect(restored.version).toMatchObject({ fileCount: 2, toolchain: 'tools-1' });
    expect(build).not.toHaveBeenCalled();
  });

  it('builds again for another entry, and for a version that has none', async () => {
    const made = await create({ build: undefined });
    expect(paths(made, true)).toEqual([]);
    const repaired = await publish(made, 1, { title: 'Sales' });
    expect(paths(repaired, true)).toHaveLength(2);
    await publish(made, 2, { entry: 'lib/data.ts' });
    expect(build).toHaveBeenCalledTimes(2);
  });

  it('takes them along into a copy without building', async () => {
    const copy = await create({
      bundle: { toolchain: 'tools-0', files: [{ path: 'index.js', content: 'built before' }] },
    });
    expect(build).not.toHaveBeenCalled();
    expect(copy.version.toolchain).toBe('tools-0');
    expect(await shown(copy)).toBe('built before');
  });

  it('removes them by no name, as they are not files of the artifact', async () => {
    const made = await create();
    expect(await tryPublish(made, 1, { remove: ['index.js'] })).toEqual({
      ok: false,
      error: { code: 'file_not_found', path: 'index.js' },
    });
  });
});

describe('a build that does not succeed', () => {
  const errors = [{ code: 'syntax', message: 'Unexpected }', path: 'App.tsx', line: 3 }];
  const refuse: BuildArtifact = async () => ({
    ok: false,
    error: { code: 'build_failed', errors },
  });

  it('saves nothing', async () => {
    expect(await tryCreate({ build: refuse })).toEqual({
      ok: false,
      error: { code: 'build_failed', errors },
    });
    expect(await Artifact.countDocuments()).toBe(0);
    expect(await ArtifactBlob.countDocuments()).toBe(0);

    const made = await create();
    const refused = await tryPublish(made, 1, { ...app('}'), build: refuse });
    expect(refused).toMatchObject({ error: { code: 'build_failed' } });
    expect(await ArtifactVersion.countDocuments()).toBe(1);
    expect(await methods.getArtifact(made.artifact.artifactId)).toMatchObject({
      currentVersion: 1,
      lastNumber: 1,
    });
  });

  it('saves nothing when sources and built files are too large together', async () => {
    const heavy: BuildArtifact = async () => ({
      ok: true,
      value: { toolchain: 't', files: [{ path: 'index.html', content: 'x'.repeat(5_000) }] },
    });
    expect(await tryCreate({ build: heavy })).toMatchObject({
      error: { code: 'version_too_large' },
    });
    expect(await Artifact.countDocuments()).toBe(0);
  });

  it('is a conflict when the live version was replaced and is gone', async () => {
    const made = await create();
    const gone: BuildArtifact = async () => {
      await publish(made, 1, app('theirs'));
      return { ok: false, error: { code: 'version_not_found' } };
    };
    expect(await tryPublish(made, 1, { ...app('mine'), build: gone })).toMatchObject({
      error: { code: 'version_conflict', current: { version: { number: 2 } } },
    });
  });
});

describe('when a build runs', () => {
  it('does not run for input that is refused', async () => {
    const tooMany = ['a', 'b', 'c', 'd'].map((name) => ({ path: `${name}.ts`, content: name }));
    expect(await tryCreate({ files: tooMany })).toMatchObject({
      error: { code: 'too_many_files' },
    });
    const made = await create();
    build.mockClear();
    expect(await tryPublish(made, 4, app('two'))).toMatchObject({
      error: { code: 'version_conflict' },
    });
    expect(build).not.toHaveBeenCalled();
  });

  it('runs once for a repeated change, which makes one version', async () => {
    const made = await create();
    const call = { ...app('two'), callKey: 'call' };
    await publish(made, 1, call);
    build.mockClear();
    const again = await publish(made, 1, call);
    expect(again).toMatchObject({ replayed: true, version: { number: 2 } });
    expect(build).not.toHaveBeenCalled();
    expect(await ArtifactVersion.countDocuments()).toBe(2);
  });

  it('is not needed again for a creation that had stored its version', async () => {
    const made = await create({ callKey: 'call' });
    const { artifactId } = made.artifact;
    /** As if the server had stopped right before the version went live. */
    await Artifact.updateOne({ artifactId }, { $set: { currentVersion: 0 } });
    const gone: BuildArtifact = async () => ({ ok: false, error: { code: 'build_unavailable' } });

    const again = await create({ callKey: 'call', build: gone });
    expect(again.artifact).toMatchObject({ artifactId, currentVersion: 1 });
    expect(await shown(again)).toBe('App.tsx=one;lib/data.ts=data');
    expect(await ArtifactVersion.countDocuments()).toBe(1);

    /** The same call of somebody else finds nothing of it. */
    const other = await tryCreate({
      callKey: 'call',
      author: new mongoose.Types.ObjectId(),
      build: gone,
    });
    expect(other).toEqual({ ok: false, error: { code: 'not_found' } });
  });
});

describe('the collector', () => {
  /** A pass after every lease has run out. */
  async function collect(): Promise<number> {
    const past = new Date(Date.now() - BLOB_LEASE_MS);
    await ArtifactBlob.updateMany({ checkAt: { $exists: true } }, { $set: { checkAt: past } });
    let removed = 0;
    for (const due of await methods.listDueArtifactBlobs(100)) {
      const blob = await methods.condemnArtifactBlob(due);
      if (blob) {
        await methods.removeArtifactBlob(blob);
        removed += 1;
      }
    }
    return removed;
  }

  it('keeps built files while a version has them, and removes them with it', async () => {
    const made = await create();
    await publish(made, 1, app('two'));
    expect(await collect()).toBe(0);
    expect(await shown(made)).toBe('App.tsx=one;lib/data.ts=data');

    await publish(made, 2, app('three'), { ...limits, versions: 1 });
    /** `App.tsx` and `index.js` of two versions. The page and the data are still in use. */
    expect(await collect()).toBe(4);
    const live = await methods.getArtifactSnapshot(made.artifact.artifactId);
    expect(live && (await shown(live))).toBe('App.tsx=three;lib/data.ts=data');
  });
});

describe('a version with calls', () => {
  const calls = '{"sales":{}}';
  const live = { calls, links: ['https://example.com/'] };
  const findLinks = jest.fn(async ({ files }: ArtifactSources) => ({
    ok: true as const,
    value: files.map(({ path }) => path).sort(),
  }));

  beforeEach(() => findLinks.mockClear());

  it('looks at all sources again for each version, and never at built files', async () => {
    const made = await create({ live });
    expect(made.version.live).toEqual(live);
    const next = await publish(made, 1, { ...app('two'), findLinks });
    expect(next.version.live).toEqual({ calls, links: ['App.tsx', 'lib/data.ts'] });
    const renamed = await publish(made, 2, { title: 'Sales', findLinks });
    expect(renamed.version.live).toEqual(next.version.live);
    expect(renamed.version.toolchain).toBe('tools-1');
  });

  it('is not saved without its links, nor when they cannot be read', async () => {
    const made = await create({ live });
    await expect(tryPublish(made, 1, app('two'))).rejects.toThrow('links');
    const gone = async () => ({
      ok: false as const,
      error: { code: 'version_not_found' as const },
    });
    expect(await tryPublish(made, 1, { ...app('two'), findLinks: gone })).toMatchObject({
      error: { code: 'version_conflict' },
    });
    expect(await ArtifactVersion.countDocuments()).toBe(1);
  });

  it('looks for nothing in a version without calls', async () => {
    const made = await create();
    const next = await publish(made, 1, { ...app('two'), findLinks });
    expect(next.version.live).toBeUndefined();
    await publish(made, 2, { ...app('three'), calls: null, findLinks });
    expect(findLinks).not.toHaveBeenCalled();
  });
});
