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

/** Give every promotion the same persisted millisecond before cleanup can run. */
function tiePromotions() {
  const { collection } = mongoose.models.Preset;
  const write = collection.findOneAndUpdate.bind(collection);
  const updatedAt = new Date();
  jest.spyOn(collection, 'findOneAndUpdate').mockImplementation(async (...args) => {
    const update = args[1];
    if (!Array.isArray(update)) {
      const promotion = update.$currentDate?.promotedAt ? { promotedAt: updatedAt } : {};
      delete update.$currentDate;
      update.$set = { ...update.$set, ...promotion, updatedAt };
    }
    return write(...args);
  });
}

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
  it('keeps one default in either save order when timestamps tie', async () => {
    tiePromotions();
    await methods.savePreset(user, { presetId: 'a', defaultPreset: true });
    await methods.savePreset(user, { presetId: 'b', defaultPreset: true });
    expect(await defaultsFor(user)).toEqual(['b']);

    const saved = await methods.savePreset(user, { presetId: 'a', defaultPreset: true });
    expect(saved.defaultPreset).toBeUndefined();
    expect(await defaultsFor(user)).toEqual(['b']);
  });

  it('keeps the explicit choice when an older server edits the previous default during cleanup', async () => {
    const Preset = mongoose.models.Preset;
    await methods.savePreset(user, { presetId: 'old', defaultPreset: true });
    const demote = Preset.updateMany.bind(Preset);
    jest
      .spyOn(Preset, 'updateMany')
      .mockImplementationOnce(((...args: Parameters<typeof demote>) =>
        Preset.collection
          .updateOne(
            { user, presetId: 'old' },
            { $set: { title: 'Renamed', updatedAt: new Date(Date.now() + 60_000) } },
          )
          .then(() => demote(...args))) as never);

    await methods.savePreset(user, { presetId: 'new', defaultPreset: true });
    expect(await defaultsFor(user)).toEqual(['new']);
  });

  it('demotes every other default of the same user, leaving other users untouched', async () => {
    await mongoose.models.Preset.create([
      { user, presetId: 'a', title: 'a', endpoint: 'openAI', defaultPreset: true, order: 0 },
      { user, presetId: 'b', endpoint: 'openAI', defaultPreset: true, promotedAt: new Date(1) },
      {
        user: otherUser,
        presetId: 'x',
        title: 'x',
        endpoint: 'openAI',
        defaultPreset: true,
        order: 0,
      },
    ]);

    await mongoose.models.Preset.updateMany(
      { user },
      { $set: { updatedAt: new Date(Date.now() + 60_000) } },
      { timestamps: false },
    );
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

  it('keeps the current default on a failed save, moves it on a good save, and lets the newer save win when an older save finishes last', async () => {
    const Preset = mongoose.models.Preset;
    await Preset.init();
    await methods.savePreset(user, {
      presetId: 'a',
      title: 'A',
      endpoint: 'openAI',
      defaultPreset: true,
    });
    await methods.savePreset(user, { presetId: 'b', title: 'B', endpoint: 'openAI' });
    await methods.savePreset(user, { presetId: 'c', title: 'C', endpoint: 'openAI' });

    await expect(
      methods.savePreset(user, {
        presetId: 'b',
        newPresetId: 'c',
        title: 'B',
        endpoint: 'openAI',
        defaultPreset: true,
      }),
    ).rejects.toMatchObject({ code: 11000 });

    expect(await defaultsFor(user)).toEqual(['a']);

    await Preset.updateOne(
      { user, presetId: 'a' },
      { $set: { updatedAt: new Date(Date.now() - 1000) } },
      { timestamps: false },
    );
    await methods.savePreset(user, {
      presetId: 'b',
      title: 'B',
      endpoint: 'openAI',
      defaultPreset: true,
    });
    expect(await defaultsFor(user)).toEqual(['b']);

    // Keep b as the default so the first promotion has a pending demotion.
    await methods.savePreset(user, { presetId: 'older', title: 'Older', endpoint: 'openAI' });
    await methods.savePreset(user, { presetId: 'newer', title: 'Newer', endpoint: 'openAI' });

    tiePromotions();
    const originalUpdateMany = Preset.updateMany.bind(Preset) as (...args: unknown[]) => unknown;
    let firstEntered!: () => void;
    const olderDemoteEntered = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });
    let releaseOlderDemote!: () => void;
    const holdOlderDemote = new Promise<void>((resolve) => {
      releaseOlderDemote = resolve;
    });
    let updateCalls = 0;
    const spy = jest.spyOn(Preset, 'updateMany').mockImplementation(((...args: unknown[]) => {
      updateCalls += 1;
      if (updateCalls === 1) {
        firstEntered();
        return holdOlderDemote.then(() => originalUpdateMany(...args));
      }
      return originalUpdateMany(...args);
    }) as never);

    try {
      const olderSave = methods.savePreset(user, {
        presetId: 'older',
        title: 'Older',
        endpoint: 'openAI',
        defaultPreset: true,
      });
      await olderDemoteEntered;

      await methods.savePreset(user, {
        presetId: 'newer',
        title: 'Newer',
        endpoint: 'openAI',
        defaultPreset: true,
      });

      releaseOlderDemote();
      await olderSave;
    } finally {
      spy.mockRestore();
    }

    expect(await defaultsFor(user)).toEqual(['newer']);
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
