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
const consent = (...calls: string[]) => ({
  publishers: ['maker'],
  calls,
  declined: ['other'],
  expiresAt: soon(),
});

let server: MongoMemoryServer;
let Consent: mongoose.Model<IArtifactConsent>;

beforeAll(async () => {
  logger.silent = true;
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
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
    await methods.saveArtifactConsent({ ...key, ...consent('a') });
    const latest = consent('b', 'c');
    await methods.saveArtifactConsent({ ...key, ...latest });
    expect(await methods.getArtifactConsent(key)).toEqual(latest);
    expect(await methods.getArtifactConsent({ ...key, artifactId: 'other' })).toBeNull();
    const user = new mongoose.Types.ObjectId().toString();
    expect(await methods.getArtifactConsent({ ...key, user })).toBeNull();
  });

  it('is kept once when two answers arrive together', async () => {
    const answers = ['a', 'b', 'c', 'd'].map((call) =>
      methods.saveArtifactConsent({ ...key, ...consent(call) }),
    );
    await Promise.all(answers);
    expect(await Consent.countDocuments({})).toBe(1);
  });

  it('ends at its time, before the database has removed it', async () => {
    await methods.saveArtifactConsent({ ...key, ...consent('a'), expiresAt: new Date(0) });
    expect(await methods.getArtifactConsent(key)).toBeNull();
  });

  it('says whether there was anything to take back', async () => {
    await methods.saveArtifactConsent({ ...key, ...consent('a') });
    expect(await methods.deleteArtifactConsent(key)).toBe(true);
    expect(await methods.deleteArtifactConsent(key)).toBe(false);
    expect(await methods.getArtifactConsent(key)).toBeNull();
  });

  it('stays within its tenant, also for a request without one', async () => {
    const inTenant = <T>(work: () => Promise<T>) =>
      tenantStorage.run({ tenantId: 'one' }, async () => work());
    await inTenant(() => methods.saveArtifactConsent({ ...key, ...consent('a') }));
    expect(await methods.getArtifactConsent(key)).toBeNull();
    expect(await methods.deleteArtifactConsent(key)).toBe(false);
    expect((await inTenant(() => methods.getArtifactConsent(key)))?.calls).toEqual(['a']);
  });
});
