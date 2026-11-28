import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { ClipModelSampleMethods } from './clipModelSample';
import { createClipModelSampleMethods } from './clipModelSample';
import { createClipModelSampleModel } from '~/models/clipModelSample';

let server: MongoMemoryServer;
let methods: ClipModelSampleMethods;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createClipModelSampleModel(mongoose);
  methods = createClipModelSampleMethods(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

describe('clip model samples', () => {
  it('returns null for an unknown model', async () => {
    expect(await methods.findClipModelSample('missing')).toBeNull();
  });

  it('counts failures and keeps the next allowed try, with no picture', async () => {
    await methods.recordClipModelSampleFailure('m/a', 'provider_failed', 1000);
    await methods.recordClipModelSampleFailure('m/a', 'provider_failed', 5000);
    expect(await methods.findClipModelSample('m/a')).toEqual({
      modelId: 'm/a',
      failures: 2,
      retryAt: 5000,
      failureCode: 'provider_failed',
    });
  });

  it('stores the picture, clears the failure state and keeps one document per model', async () => {
    await methods.recordClipModelSampleFailure('m/b', 'provider_failed', 1000);
    await methods.saveClipModelSample({ modelId: 'm/b', mime: 'image/png', base64: 'AAAA' });
    await methods.saveClipModelSample({ modelId: 'm/b', mime: 'image/png', base64: 'BBBB' });
    expect(await methods.findClipModelSample('m/b')).toEqual({
      modelId: 'm/b',
      mime: 'image/png',
      base64: 'BBBB',
      failures: 0,
    });
    expect(await mongoose.models.ClipModelSample.countDocuments({ modelId: 'm/b' })).toBe(1);
  });
});
