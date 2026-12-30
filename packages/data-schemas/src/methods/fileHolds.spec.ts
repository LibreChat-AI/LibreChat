import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { FileContext } from 'librechat-data-provider';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { IMongoFile } from '~/types';
import { createFileStorageMethods } from './fileStorage';
import { holdFiles, holdRows } from './fileHolds';
import { createModels } from '../models';
import { createMethods } from './index';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const DAY = 24 * 60 * 60 * 1000;
const permanent = {};

let server: InstanceType<typeof MongoMemoryServer>;
let methods: ReturnType<typeof createMethods>;
let storage: ReturnType<typeof createFileStorageMethods>;
let File: mongoose.Model<IMongoFile>;
const user = new mongoose.Types.ObjectId().toString();

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  Object.assign(mongoose.models, createModels(mongoose));
  File = mongoose.models.File as mongoose.Model<IMongoFile>;
  methods = createMethods(mongoose);
  storage = createFileStorageMethods(mongoose);
  await mongoose.connect(server.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

beforeEach(async () => {
  await File.deleteMany({});
});

afterEach(() => {
  jest.restoreAllMocks();
});

const hold = (ids: string[], holder: { expiredAt?: Date | null }, owner = user) =>
  holdFiles(mongoose, ids, { user: owner }, holder);
const state = async (file_id: string) => {
  const file = await File.findOne({ file_id }).select('+retentionHold').lean();
  return { expiredAt: file?.expiredAt ?? null, retentionHold: file?.retentionHold ?? null };
};

async function upload(extra: Partial<IMongoFile> = {}) {
  const file_id = randomUUID();
  await File.create({
    user,
    file_id,
    context: 'message_attachment',
    filename: 'upload',
    filepath: 'upload.txt',
    type: 'text/plain',
    bytes: 1,
    ...extra,
  });
  return file_id;
}

describe('a holder that never ends', () => {
  it('leaves an undated upload and a held one alone', async () => {
    const mark = new Date(Date.now() + 3 * DAY);
    const undated = await upload();
    const held = await upload({ retentionHold: mark });

    expect(await hold([undated, held], permanent)).toBe(0);
    expect(await state(undated)).toEqual({ expiredAt: null, retentionHold: null });
    expect(await state(held)).toEqual({ expiredAt: null, retentionHold: mark });
  });

  it('moves the deadline of a dated upload into the mark @scenario:permanent-hold-moves-a-deadline-into-the-mark', async () => {
    const early = new Date(Date.now() + 3 * DAY);
    const late = new Date(Date.now() + 5 * DAY);
    const first = await upload({ expiredAt: early });
    const second = await upload({ expiredAt: late });

    expect(await hold([first, second, first], permanent)).toBe(2);
    expect(await state(first)).toEqual({ expiredAt: null, retentionHold: early });
    expect(await state(second)).toEqual({ expiredAt: null, retentionHold: late });
  });

  it('keeps the later of the mark and the deadline of an upload that has both', async () => {
    const mark = new Date(Date.now() + 9 * DAY);
    const deadline = new Date(Date.now() + 2 * DAY);
    const file = await upload({ expiredAt: deadline, retentionHold: mark });

    expect(await hold([file], permanent)).toBe(1);
    expect(await state(file)).toEqual({ expiredAt: null, retentionHold: mark });
  });

  it('keeps an upload that expired and was not swept yet @scenario:attach-after-expiry-before-the-sweep-keeps-the-upload', async () => {
    const now = new Date();
    const expired = new Date(now.getTime() - 1000);
    const file = await upload({ expiredAt: expired });
    expect((await methods.getExpiredFiles(10, { now })).map((f) => f.file_id)).toEqual([file]);

    const before = Date.now();
    await hold([file], permanent);

    expect(await methods.getExpiredFiles(10, { now })).toEqual([]);
    const { expiredAt, retentionHold } = await state(file);
    expect(expiredAt).toBeNull();
    // The mark is the later of the deadline and a day out: nothing looks at the upload before then.
    expect(retentionHold?.getTime()).toBeGreaterThanOrEqual(before + DAY);
    expect(retentionHold?.getTime()).toBeLessThanOrEqual(Date.now() + DAY);
  });

  it('pushes a mark that is due soon a day out and leaves a later one alone @scenario:hold-pushes-a-due-mark-a-day-out', async () => {
    const due = await upload({ retentionHold: new Date(Date.now() - DAY) });
    const soon = await upload({ retentionHold: new Date(Date.now() + DAY / 4) });
    const far = new Date(Date.now() + 2 * DAY);
    const later = await upload({ retentionHold: far });
    const before = Date.now();

    expect(await hold([due, soon, later], permanent)).toBe(2);

    for (const file of [due, soon]) {
      const { expiredAt, retentionHold } = await state(file);
      expect(expiredAt).toBeNull();
      expect(retentionHold?.getTime()).toBeGreaterThanOrEqual(before + DAY);
      expect(retentionHold?.getTime()).toBeLessThanOrEqual(Date.now() + DAY);
    }
    expect(await state(later)).toEqual({ expiredAt: null, retentionHold: far });
    // Nothing is left to push out, so the next hold reads and writes nothing.
    const bulkWrite = jest.spyOn(File, 'bulkWrite');
    expect(await hold([due, soon, later], permanent)).toBe(0);
    expect(bulkWrite).not.toHaveBeenCalled();
  });

  it('protects a file whose deadline another hold raised after it was read @scenario:permanent-hold-survives-a-concurrent-deadline-raise', async () => {
    const raised = new Date(Date.now() + 9 * DAY);
    const file = await upload({ expiredAt: new Date(Date.now() + DAY) });
    const bulkWrite = File.bulkWrite.bind(File);
    jest
      .spyOn(File, 'bulkWrite')
      .mockImplementationOnce(((...args: Parameters<typeof bulkWrite>) =>
        hold([file], { expiredAt: raised }).then(() =>
          bulkWrite(...args),
        )) as unknown as typeof File.bulkWrite);

    expect(await hold([file], permanent)).toBe(1);
    expect(await state(file)).toEqual({ expiredAt: null, retentionHold: raised });
  });

  it('holds a long list in batches, one read and one write each, whatever the deadlines @scenario:large-hold-reads-the-uploads-in-batches', async () => {
    const start = Date.now() + 3 * DAY;
    const ids: string[] = Array.from({ length: 600 }, () => randomUUID());
    const deadline = (index: number) => new Date(start + index);
    await File.insertMany(
      ids.map((file_id, index) => ({
        user,
        file_id,
        context: 'message_attachment',
        filename: 'upload',
        filepath: 'upload.txt',
        type: 'text/plain',
        bytes: 1,
        expiredAt: deadline(index),
      })),
    );
    const find = jest.spyOn(File, 'find');
    const bulkWrite = jest.spyOn(File, 'bulkWrite');

    expect(await hold(ids, permanent)).toBe(600);

    expect(find).toHaveBeenCalledTimes(3);
    expect(bulkWrite).toHaveBeenCalledTimes(3);
    const lookups = find.mock.calls as unknown as Array<[{ file_id: { $in: string[] } }]>;
    for (const [filter] of lookups) {
      expect(filter.file_id.$in.length).toBeLessThanOrEqual(256);
    }
    const held = await File.find({ file_id: { $in: ids } })
      .select('+retentionHold')
      .lean();
    expect(held.every((file) => file.expiredAt == null)).toBe(true);
    for (const file of held) {
      expect(file.retentionHold).toEqual(deadline(ids.indexOf(file.file_id)));
    }
  });

  it('renews the hold of a queued upload that nothing else has raised', async () => {
    const due = new Date(Date.now() - DAY);
    const older = new Date(due.getTime() - DAY);
    const queued = await upload({ retentionHold: due, queuedUploadHold: due });
    const raised = await upload({ retentionHold: due, queuedUploadHold: older });

    expect(await hold([queued, raised], permanent)).toBe(2);

    const read = (file_id: string) =>
      File.findOne({ file_id }).select('+retentionHold +queuedUploadHold').lean();
    const renewed = await read(queued);
    expect(renewed?.queuedUploadHold?.getTime()).toBeGreaterThan(Date.now());
    expect(renewed?.queuedUploadHold).toEqual(renewed?.retentionHold);
    expect((await read(raised))?.queuedUploadHold).toEqual(older);
  });

  it('fails instead of leaving a file unprotected when its deadline never stops changing', async () => {
    const file = await upload({ expiredAt: new Date(Date.now() + DAY) });
    const bulkWrite = File.bulkWrite.bind(File);
    jest.spyOn(File, 'bulkWrite').mockImplementation(((...args: Parameters<typeof bulkWrite>) =>
      File.findOne({ file_id: file })
        .lean()
        .then((current) =>
          File.updateOne(
            { file_id: file },
            { $set: { expiredAt: new Date((current?.expiredAt?.getTime() ?? 0) + 1000) } },
            { timestamps: false },
          ),
        )
        .then(() => bulkWrite(...args))) as unknown as typeof File.bulkWrite);

    await expect(hold([file], permanent)).rejects.toThrow('did not settle');
    expect((await state(file)).expiredAt).not.toBeNull();
  });
});

describe('a holder that ends', () => {
  it('only raises a deadline or a mark, never lowers one @scenario:dated-hold-only-raises-a-deadline', async () => {
    const holder = new Date(Date.now() + 10 * DAY);
    const sooner = new Date(Date.now() + DAY);
    const later = new Date(Date.now() + 20 * DAY);
    const raised = await upload({ expiredAt: sooner });
    const kept = await upload({ expiredAt: later });
    const marked = await upload({ retentionHold: sooner });
    const longer = await upload({ retentionHold: later });
    const undated = await upload();

    expect(await hold([raised, kept, marked, longer, undated], { expiredAt: holder })).toBe(2);
    expect(await state(raised)).toEqual({ expiredAt: holder, retentionHold: null });
    expect(await state(kept)).toEqual({ expiredAt: later, retentionHold: null });
    expect(await state(marked)).toEqual({ expiredAt: null, retentionHold: holder });
    expect(await state(longer)).toEqual({ expiredAt: null, retentionHold: later });
    expect(await state(undated)).toEqual({ expiredAt: null, retentionHold: null });
  });

  it('gives the same result in either order with a permanent holder', async () => {
    const deadline = new Date(Date.now() + DAY);
    const holder = new Date(Date.now() + 7 * DAY);
    const a = await upload({ expiredAt: deadline });
    const b = await upload({ expiredAt: deadline });

    await hold([a], { expiredAt: holder });
    await hold([a], permanent);
    await hold([b], permanent);
    await hold([b], { expiredAt: holder });

    expect(await state(a)).toEqual({ expiredAt: null, retentionHold: holder });
    expect(await state(b)).toEqual({ expiredAt: null, retentionHold: holder });
  });
});

describe('the rows of a batch', () => {
  it('hold a file until the latest of their deadlines, in any order', async () => {
    const early = new Date(Date.now() + 2 * DAY);
    const late = new Date(Date.now() + 9 * DAY);
    const files = await Promise.all([early, late].map(() => upload({ expiredAt: new Date() })));
    const row = (id: string, expiredAt: Date) => ({ user, expiredAt, ids: [id] });

    await holdRows(mongoose, [
      row(files[0], early),
      row(files[0], late),
      row(files[1], late),
      row(files[1], early),
    ]);

    for (const file of files) expect((await state(file)).expiredAt).toEqual(late);
  });
});

describe('which files a hold touches', () => {
  it('leaves other owners, other tenants, trashed files, agent contexts and deleting files alone @scenario:hold-leaves-other-owners-and-agent-uploads-alone', async () => {
    const deadline = new Date(Date.now() + 3 * DAY);
    const other = new mongoose.Types.ObjectId();
    const foreign = await upload({ user: other, expiredAt: deadline });
    const tenant = await upload({ tenantId: 'tenant-a', expiredAt: deadline });
    const trashed = await upload({ trashedAt: new Date(), expiredAt: deadline });
    const contexts = await Promise.all(
      [FileContext.agents, FileContext.assistants, FileContext.skill_file, FileContext.avatar].map(
        (context) => upload({ context, expiredAt: deadline }),
      ),
    );
    const deleting = await upload({
      expiredAt: deadline,
      storageOperations: { deleting: 'token', deletionPending: true },
    });
    const pending = await upload({
      expiredAt: deadline,
      storageOperations: { deletionPending: true },
    });
    const own = await upload({ expiredAt: deadline });

    const ids = [foreign, tenant, trashed, ...contexts, deleting, pending, own];
    expect(await hold(ids, permanent)).toBe(1);
    for (const id of ids.slice(0, -1)) expect((await state(id)).expiredAt).toEqual(deadline);
    expect(await state(own)).toEqual({ expiredAt: null, retentionHold: deadline });
  });

  it('holds the files of one tenant and ignores an owner that is not an object id', async () => {
    const deadline = new Date(Date.now() + DAY);
    const tenant = await upload({ tenantId: 'tenant-a', expiredAt: deadline });

    expect(await hold([tenant], permanent, 'not-an-object-id')).toBe(0);
    expect(await holdFiles(mongoose, [tenant], { user, tenantId: 'tenant-a' }, permanent)).toBe(1);
    expect(await holdFiles(mongoose, [], { user }, permanent)).toBe(0);
  });
});

describe('the deletion fence', () => {
  const snapshot = async (file_id: string) => {
    const file = await File.findOne({ file_id }).lean();
    return {
      file_id,
      userId: user,
      tenantId: null,
      token: randomUUID(),
      updatedAt: file?.updatedAt,
      expiredAt: file?.expiredAt,
    };
  };

  it('claims a dated file that is still as the sweep saw it', async () => {
    const file = await upload({ expiredAt: new Date(Date.now() - 1000) });
    expect(await storage.acquireFileDeletion(await snapshot(file))).toEqual({ resumed: false });
  });

  it('refuses a claim for a file a permanent holder took after the snapshot @scenario:attach-before-claim-keeps-the-expired-upload', async () => {
    const file = await upload({ expiredAt: new Date(Date.now() - 1000) });
    const seen = await snapshot(file);

    await hold([file], permanent);

    expect(await storage.acquireFileDeletion(seen)).toBeNull();
    expect((await state(file)).expiredAt).toBeNull();
  });

  it('refuses a claim for a file a dated holder extended after the snapshot', async () => {
    const file = await upload({ expiredAt: new Date(Date.now() - 1000) });
    const seen = await snapshot(file);

    await hold([file], { expiredAt: new Date(Date.now() + DAY) });

    expect(await storage.acquireFileDeletion(seen)).toBeNull();
  });

  it('leaves a file alone that a claim already holds @scenario:claim-before-attach-leaves-the-file-alone', async () => {
    const deadline = new Date(Date.now() - 1000);
    const file = await upload({ expiredAt: deadline });
    expect(await storage.acquireFileDeletion(await snapshot(file))).toEqual({ resumed: false });

    expect(await hold([file], permanent)).toBe(0);
    expect(await hold([file], { expiredAt: new Date(Date.now() + DAY) })).toBe(0);
    expect((await state(file)).expiredAt).toEqual(deadline);
  });

  it('keeps a file that carries a mark out of the sweep and refuses a claim on it @scenario:marked-upload-cannot-be-claimed-for-expiry', async () => {
    const now = new Date();
    const deadline = new Date(now.getTime() - 1000);
    const marked = await upload({ expiredAt: deadline, retentionHold: deadline });
    const plain = await upload({ expiredAt: deadline });

    expect((await methods.getExpiredFiles(10, { now })).map((f) => f.file_id)).toEqual([plain]);
    expect(await storage.acquireFileDeletion(await snapshot(marked))).toBeNull();
  });

  it('does not fence the delete of a file that carried no deadline when it was read', async () => {
    const file = await upload();
    const seen = await snapshot(file);
    await File.updateOne(
      { file_id: file },
      { $set: { retentionHold: new Date(Date.now() + DAY) } },
      { timestamps: false },
    );

    expect(seen.expiredAt).toBeUndefined();
    expect(await storage.acquireFileDeletion(seen)).toEqual({ resumed: false });
  });
});
