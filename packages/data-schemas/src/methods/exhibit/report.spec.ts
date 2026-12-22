import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { ArtifactReport, ArtifactReportKey, IArtifactReport } from '~/types/exhibit';
import { createAclEntryMethods } from '~/methods/aclEntry';
import { tenantStorage } from '~/config/tenantContext';
import { createExhibitMethods } from './index';
import { createModels } from '~/models';
import logger from '~/config/winston';

const methods = createExhibitMethods(mongoose, createAclEntryMethods(mongoose));
const user = new mongoose.Types.ObjectId();
const key: ArtifactReportKey = { artifactId: 'one', number: 2, user, source: 'viewer' };

const broken: ArtifactReport = {
  status: 'errors',
  errors: [{ message: 'rows is not defined', path: 'app.js', line: 3 }],
  failedRequests: [{ url: 'data.json', reason: 'not_in_artifact' }],
  violations: [{ directive: 'connect-src', url: 'https://example.com' }],
  signals: { textLength: 12, elements: 4, emptyCanvases: 1, overflows: false, firstContent: 80 },
};
const fine: ArtifactReport = { status: 'ok', errors: [], failedRequests: [], violations: [] };

const expiresAt = new Date(Date.now() + 86_400_000);
const save = (renderId: string, report: ArtifactReport, other: Partial<ArtifactReportKey> = {}) =>
  methods.saveArtifactReport({ ...key, ...other, renderId, expiresAt, report });

let server: MongoMemoryServer;
let Report: mongoose.Model<IArtifactReport>;

beforeAll(async () => {
  logger.silent = true;
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  Report = createModels(mongoose).ArtifactReport;
  await Report.init();
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

afterEach(async () => {
  jest.restoreAllMocks();
  await Report.deleteMany({});
});

it('returns what was reported last, with nothing left of the report before', async () => {
  expect(await methods.getArtifactReport(key)).toBeNull();
  await save('first', broken);
  expect(await methods.getArtifactReport(key)).toMatchObject({ ...broken, renderId: 'first' });

  await save('second', fine, { user: user.toString() });
  const last = await methods.getArtifactReport(key);
  expect(last).toMatchObject({ ...fine, renderId: 'second' });
  expect(last?.signals).toBeUndefined();
  expect(await Report.countDocuments()).toBe(1);
});

it('finds the report and the no to this question, each in a row of its own', async () => {
  const none = { report: null, declined: false };
  const answer = (ask: string, other = {}) => methods.getArtifactAnswer({ ...key, ...other, ask });
  expect(await answer('one')).toEqual(none);

  await save('one', { ...fine, status: 'declined' }, { source: 'declined' });
  expect(await answer('one')).toEqual({ report: null, declined: true });
  expect(await answer('two')).toEqual(none);
  expect(await methods.getArtifactReport(key)).toBeNull();

  await save('display', broken);
  expect(await answer('one')).toMatchObject({ report: broken, declined: true });
  expect(await answer('two')).toMatchObject({ report: broken, declined: false });
  expect(await answer('one', { user: new mongoose.Types.ObjectId() })).toEqual(none);
  expect(await answer('one', { number: 3 })).toEqual(none);
  await tenantStorage.run({ tenantId: 'other' }, async () => {
    expect(await answer('one')).toEqual(none);
  });
});

it('counts the same report again as a new one', async () => {
  await save('first', fine);
  const past = new Date(Date.now() - 60_000);
  await Report.collection.updateOne({}, { $set: { updatedAt: past } });
  await save('first', fine);
  const again = await methods.getArtifactReport(key);
  expect(again?.updatedAt.getTime()).toBeGreaterThan(past.getTime());
});

it('keeps persons, versions, artifacts and tenants apart', async () => {
  const inTenant = <T>(tenantId: string, run: () => Promise<T>) =>
    tenantStorage.run({ tenantId }, run);
  await inTenant('a', () => save('mine', broken));
  await inTenant('b', () => save('other tenant', fine));

  await inTenant('a', async () => {
    const others = [
      { ...key, user: new mongoose.Types.ObjectId() },
      { ...key, number: 1 },
      { ...key, artifactId: 'two' },
    ];
    expect(await Promise.all(others.map(methods.getArtifactReport))).toEqual([null, null, null]);
    expect(await methods.getArtifactReport(key)).toMatchObject({ renderId: 'mine' });
  });
});

it('keeps what is reported without a tenant apart from every tenant', async () => {
  await tenantStorage.run({ tenantId: 'a' }, async () => save('tenant', broken));
  expect(await methods.getArtifactReport(key)).toBeNull();
  await save('none', fine);
  await save('none again', fine);
  expect(await methods.getArtifactReport(key)).toMatchObject({ renderId: 'none again' });
  await tenantStorage.run({ tenantId: 'a' }, async () => {
    expect(await methods.getArtifactReport(key)).toMatchObject({ renderId: 'tenant' });
  });
  expect(await Report.countDocuments()).toBe(2);
});

it('keeps one row when the first reports arrive at the same time', async () => {
  const renders = Array.from({ length: 8 }, (_, i) => `render-${i}`);
  await Promise.all(renders.map((id) => save(id, fine)));
  expect(await Report.countDocuments()).toBe(1);
});

it('tries once more when another report made the row first, and only then', async () => {
  const update = jest.spyOn(Report, 'updateOne');
  const taken = Object.assign(new Error('taken'), { code: 11000 });
  update.mockRejectedValueOnce(taken);
  await save('late', fine);
  expect(await methods.getArtifactReport(key)).toMatchObject({ renderId: 'late' });

  update.mockClear();
  update.mockRejectedValueOnce(new Error('down'));
  await expect(save('never', fine)).rejects.toThrow('down');
  expect(update).toHaveBeenCalledTimes(1);
  expect(await methods.getArtifactReport(key)).toMatchObject({ renderId: 'late' });
});

it('refuses a status it does not know', async () => {
  const unknown = { ...fine, status: 'great' };
  await expect(
    Reflect.apply(methods.saveArtifactReport, undefined, [
      { ...key, renderId: 'bad', expiresAt, report: unknown },
    ]),
  ).rejects.toThrow(/great/);
  expect(await Report.countDocuments()).toBe(0);
});

it('is removed with the account, also where the artifact belongs to someone else', async () => {
  const colleague = new mongoose.Types.ObjectId();
  await save('mine', broken);
  await save('theirs', fine, { user: colleague });
  expect(await methods.deleteUserArtifacts(user.toString())).toBe(0);
  expect(await methods.getArtifactReport(key)).toBeNull();
  expect(await methods.getArtifactReport({ ...key, user: colleague })).not.toBeNull();
});

it('is kept until the time its writer gave', async () => {
  await save('mine', fine);
  expect(await methods.getArtifactReport(key)).toMatchObject({ expiresAt });
  expect(await Report.collection.indexes()).toContainEqual(
    expect.objectContaining({ key: { expiresAt: 1 }, expireAfterSeconds: 0 }),
  );
});

it('makes its indexes before the first report where they are not made by themselves', async () => {
  await Report.collection.dropIndexes();
  const fresh = createExhibitMethods(mongoose, createAclEntryMethods(mongoose));
  await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      fresh.saveArtifactReport({ ...key, renderId: `render-${i}`, expiresAt, report: fine }),
    ),
  );
  expect(await Report.countDocuments()).toBe(1);
  expect(await Report.collection.indexes()).toHaveLength(4);
});

it('tries to make its indexes again after a failure, and saves nothing without them', async () => {
  const fresh = createExhibitMethods(mongoose, createAclEntryMethods(mongoose));
  const input = { ...key, renderId: 'one', expiresAt, report: fine };
  jest.spyOn(Report, 'createIndexes').mockRejectedValueOnce(new Error('down'));
  await expect(fresh.saveArtifactReport(input)).rejects.toThrow('down');
  expect(await Report.countDocuments()).toBe(0);
  await fresh.saveArtifactReport(input);
  expect(await Report.countDocuments()).toBe(1);
});
