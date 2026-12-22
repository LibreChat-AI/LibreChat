import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createPresetMethods } from './preset';
import { createModels } from '~/models';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

let mongoServer: InstanceType<typeof MongoMemoryServer>;
let methods: ReturnType<typeof createPresetMethods>;

const user = new mongoose.Types.ObjectId().toString();
const otherUser = new mongoose.Types.ObjectId().toString();

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  createModels(mongoose);
  methods = createPresetMethods(mongoose);
  await mongoose.connect(mongoServer.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

beforeEach(async () => {
  await mongoose.models.Preset.deleteMany({});
});

async function defaultsFor(owner: string): Promise<string[]> {
  const docs = await mongoose.models.Preset.find({ user: owner, defaultPreset: true }).lean();
  return docs.map((doc) => doc.presetId as string).sort();
}

it('rejects when MongoDB cannot persist the preset', async () => {
  const Preset = mongoose.models.Preset;
  await Preset.init();
  await methods.savePreset(user, { presetId: 'original', title: 'Original' });
  await methods.savePreset(user, { presetId: 'existing', title: 'Existing' });

  await expect(
    methods.savePreset(user, { presetId: 'original', newPresetId: 'existing' }),
  ).rejects.toMatchObject({ code: 11000 });
});

describe('savePreset default handling', () => {
  it('demotes every other default of the same user, leaving other users untouched', async () => {
    await mongoose.models.Preset.create([
      { user, presetId: 'a', title: 'a', endpoint: 'openAI', defaultPreset: true, order: 0 },
      { user, presetId: 'b', title: 'b', endpoint: 'openAI', defaultPreset: true, order: 0 },
      {
        user: otherUser,
        presetId: 'x',
        title: 'x',
        endpoint: 'openAI',
        defaultPreset: true,
        order: 0,
      },
    ]);

    await methods.savePreset(user, {
      presetId: 'c',
      title: 'c',
      endpoint: 'openAI',
      defaultPreset: true,
    });

    expect(await defaultsFor(user)).toEqual(['c']);
    expect(await defaultsFor(otherUser)).toEqual(['x']);
  });

  it('keeps the default flag when re-saving the current default', async () => {
    await methods.savePreset(user, {
      presetId: 'a',
      title: 'a',
      endpoint: 'openAI',
      defaultPreset: true,
    });
    await methods.savePreset(user, {
      presetId: 'a',
      title: 'renamed',
      endpoint: 'openAI',
      defaultPreset: true,
    });

    expect(await defaultsFor(user)).toEqual(['a']);
  });
});

describe('savePreset field clearing', () => {
  it('unsets fields explicitly passed as null while keeping omitted fields intact', async () => {
    await methods.savePreset(user, {
      presetId: 'clear-1',
      title: 'Preset One',
      endpoint: 'openAI',
      model: 'gpt-4o',
      promptPrefix: 'Always answer in French.',
      max_tokens: 512,
      temperature: 0.3,
    });

    const updated = await methods.savePreset(user, {
      presetId: 'clear-1',
      title: 'Preset One',
      endpoint: 'openAI',
      model: 'gpt-4o',
      promptPrefix: null,
      max_tokens: null,
    });

    expect('message' in updated).toBe(false);
    const stored = await mongoose.models.Preset.findOne({ presetId: 'clear-1', user }).lean();
    expect(stored).not.toBeNull();
    expect(Object.prototype.hasOwnProperty.call(stored, 'promptPrefix')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(stored, 'max_tokens')).toBe(false);
    expect(stored?.temperature).toBe(0.3);
  });

  it('combines null unsets with defaultPreset removal and protects required metadata fields', async () => {
    await methods.savePreset(user, {
      presetId: 'clear-2',
      title: 'Default Preset',
      endpoint: 'openAI',
      model: 'gpt-4o',
      promptPrefix: 'Be terse.',
      defaultPreset: true,
    });

    await methods.savePreset(user, {
      presetId: 'clear-2',
      title: 'Default Preset',
      endpoint: null,
      user: null,
      defaultPreset: false,
      promptPrefix: null,
    });

    const stored = await mongoose.models.Preset.findOne({ presetId: 'clear-2', user }).lean();
    expect(stored).not.toBeNull();
    expect(stored?.endpoint).toBe('openAI');
    expect(stored?.user).toBe(user);
    expect(Object.prototype.hasOwnProperty.call(stored, 'promptPrefix')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(stored, 'defaultPreset')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(stored, 'order')).toBe(false);
  });
});
