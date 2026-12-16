import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { ArtifactReport, ArtifactReportKey, IArtifactReport } from '~/types/exhibit';
import { ARTIFACT_REPORT_TTL_SECONDS } from '~/schema/exhibit';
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
  await methods.saveArtifactReport(key, 'first', broken);
  expect(await methods.getArtifactReport(key)).toMatchObject({ ...broken, renderId: 'first' });

  await methods.saveArtifactReport({ ...key, user: user.toString() }, 'second', fine);
  const last = await methods.getArtifactReport(key);
  expect(last).toMatchObject({ ...fine, renderId: 'second' });
  expect(last?.signals).toBeUndefined();
  expect(await Report.countDocuments()).toBe(1);
});

it('counts the same report again as a new one', async () => {
  await methods.saveArtifactReport(key, 'first', fine);
  const past = new Date(Date.now() - 60_000);
  await Report.collection.updateOne({}, { $set: { updatedAt: past } });
  await methods.saveArtifactReport(key, 'first', fine);
  const again = await methods.getArtifactReport(key);
  expect(again?.updatedAt.getTime()).toBeGreaterThan(past.getTime());
});

it('keeps persons, versions, artifacts and tenants apart', async () => {
  const inTenant = <T>(tenantId: string, run: () => Promise<T>) =>
    tenantStorage.run({ tenantId }, run);
  await inTenant('a', () => methods.saveArtifactReport(key, 'mine', broken));
  await inTenant('b', () => methods.saveArtifactReport(key, 'other tenant', fine));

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

it('keeps one row when the first reports arrive at the same time', async () => {
  const renders = Array.from({ length: 8 }, (_, i) => `render-${i}`);
  await Promise.all(renders.map((id) => methods.saveArtifactReport(key, id, fine)));
  expect(await Report.countDocuments()).toBe(1);
});

it('tries once more when another report made the row first, and only then', async () => {
  const update = jest.spyOn(Report, 'updateOne');
  const taken = Object.assign(new Error('taken'), { code: 11000 });
  update.mockRejectedValueOnce(taken);
  await methods.saveArtifactReport(key, 'late', fine);
  expect(await methods.getArtifactReport(key)).toMatchObject({ renderId: 'late' });

  update.mockClear();
  update.mockRejectedValueOnce(new Error('down'));
  await expect(methods.saveArtifactReport(key, 'never', fine)).rejects.toThrow('down');
  expect(update).toHaveBeenCalledTimes(1);
  expect(await methods.getArtifactReport(key)).toMatchObject({ renderId: 'late' });
});

it('refuses a status it does not know', async () => {
  const unknown = { ...fine, status: 'great' };
  await expect(
    Reflect.apply(methods.saveArtifactReport, undefined, [key, 'bad', unknown]),
  ).rejects.toThrow(/great/);
  expect(await Report.countDocuments()).toBe(0);
});

it('is removed with the account, also where the artifact belongs to someone else', async () => {
  const colleague = new mongoose.Types.ObjectId();
  await methods.saveArtifactReport(key, 'mine', broken);
  await methods.saveArtifactReport({ ...key, user: colleague }, 'theirs', fine);
  expect(await methods.deleteUserArtifacts(user.toString())).toBe(0);
  expect(await methods.getArtifactReport(key)).toBeNull();
  expect(await methods.getArtifactReport({ ...key, user: colleague })).not.toBeNull();
});

it('is removed a while after the version was last looked at', async () => {
  const indexes = await Report.collection.indexes();
  expect(indexes).toContainEqual(
    expect.objectContaining({
      key: { updatedAt: 1 },
      expireAfterSeconds: ARTIFACT_REPORT_TTL_SECONDS,
    }),
  );
});
