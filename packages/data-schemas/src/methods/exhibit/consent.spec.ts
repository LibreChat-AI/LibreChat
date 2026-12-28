import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { IArtifactConsent } from '~/types/exhibit';
import { createExhibitConsentMethods } from './consent';
import { tenantStorage } from '~/config/tenantContext';
import { createModels } from '~/models';
import logger from '~/config/winston';

const methods = createExhibitConsentMethods(mongoose);
const key = { artifactId: 'sales', user: new mongoose.Types.ObjectId().toString() };
const soon = () => new Date(Date.now() + 60_000);
const answer = (page: string, expiresAt: Date, ...calls: string[]) => ({
  page,
  expiresAt,
  calls: calls.map((call) => ({ call, seen: call, isAllowed: true })),
});
const end = soon();
const consent = (...calls: string[]) => ({ answers: [answer('page', end, ...calls)] });
const first = (...calls: string[]) =>
  methods.saveArtifactConsent({ ...key, ...consent(...calls), revision: null });

let server: MongoMemoryServer;
let Consent: mongoose.Model<IArtifactConsent>;

beforeAll(async () => {
  logger.silent = true;
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
  Consent = createModels(mongoose).ArtifactConsent;
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

afterEach(() => mongoose.connection.db?.collection('artifactconsents').deleteMany({}));

describe('consent to the calls of an artifact', () => {
  it('is what the person has allowed last, for this artifact only', async () => {
    expect(await methods.getArtifactConsent(key)).toBeNull();
    const revision = await first('a');
    const latest = consent('b', 'c');
    const next = await methods.saveArtifactConsent({ ...key, ...latest, revision });
    expect(next).not.toBe(revision);
    expect(await methods.getArtifactConsent(key)).toEqual({ ...latest, revision: next });
    expect(await methods.getArtifactConsent({ ...key, artifactId: 'other' })).toBeNull();
    const user = new mongoose.Types.ObjectId().toString();
    expect(await methods.getArtifactConsent({ ...key, user })).toBeNull();
  });

  it('is kept once when several answers to the same state arrive together', async () => {
    const answers = await Promise.all(['a', 'b', 'c', 'd'].map((call) => first(call)));
    expect(answers.filter(Boolean)).toHaveLength(1);
    expect(await Consent.countDocuments({})).toBe(1);
  });

  it('does not come back through an answer that began before it was taken back', async () => {
    const revision = await first('a');
    await methods.deleteArtifactConsent(key);
    const late = { ...key, ...consent('b'), revision };
    expect(await methods.saveArtifactConsent(late)).toBeNull();
    expect(await methods.getArtifactConsent(key)).toBeNull();
    await first('c');
    expect(await methods.saveArtifactConsent(late)).toBeNull();
    expect((await methods.getArtifactConsent(key))?.answers).toEqual(consent('c').answers);
  });

  it('ends at its time, before the database has removed it', async () => {
    const answers = [answer('page', new Date(0), 'a')];
    await methods.saveArtifactConsent({ ...key, answers, revision: null });
    expect(await methods.getArtifactConsent(key)).toBeNull();
    expect(await first('b')).toEqual(expect.any(String));
    expect(await Consent.countDocuments({})).toBe(1);
  });

  it('ends for each page at its own time', async () => {
    const [ended, lasting] = [answer('old', new Date(0), 'a'), answer('new', end, 'b')];
    await methods.saveArtifactConsent({ ...key, answers: [lasting, ended], revision: null });
    expect((await methods.getArtifactConsent(key))?.answers).toEqual([lasting]);
    expect((await Consent.findOne().lean())?.expiresAt).toEqual(end);
  });

  it('says whether there was anything to take back', async () => {
    await first('a');
    expect(await methods.deleteArtifactConsent(key)).toBe(true);
    expect(await methods.deleteArtifactConsent(key)).toBe(false);
    expect(await methods.getArtifactConsent(key)).toBeNull();
  });

  it('stays within its tenant, also for a request without one', async () => {
    const inTenant = <T>(work: () => Promise<T>) =>
      tenantStorage.run({ tenantId: 'one' }, async () => work());
    await inTenant(() => first('a'));
    expect(await methods.getArtifactConsent(key)).toBeNull();
    expect(await methods.deleteArtifactConsent(key)).toBe(false);
    const kept = await inTenant(() => methods.getArtifactConsent(key));
    expect(kept?.answers).toEqual(consent('a').answers);
  });
});
