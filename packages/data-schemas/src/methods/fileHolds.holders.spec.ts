import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { IMongoFile } from '~/types';
import { createModels } from '../models';
import { createMethods } from './index';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const DAY = 24 * 60 * 60 * 1000;

let server: InstanceType<typeof MongoMemoryServer>;
let methods: ReturnType<typeof createMethods>;
let File: mongoose.Model<IMongoFile>;
const user = new mongoose.Types.ObjectId();
const owner = user.toString();

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  Object.assign(mongoose.models, createModels(mongoose));
  File = mongoose.models.File as mongoose.Model<IMongoFile>;
  methods = createMethods(mongoose);
  await mongoose.connect(server.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

afterEach(() => {
  jest.restoreAllMocks();
});

beforeEach(async () => {
  await File.deleteMany({});
  await mongoose.models.Agent.deleteMany({});
  await mongoose.models.Schedule.deleteMany({});
  await mongoose.models.ChatProject.deleteMany({});
});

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

const agentData = (extra: Record<string, unknown> = {}) => ({
  id: `agent_${randomUUID()}`,
  name: 'Agent',
  provider: 'test',
  model: 'test-model',
  author: user,
  ...extra,
});

const scheduleData = (extra: Record<string, unknown> = {}) => ({
  id: `sched_${randomUUID()}`,
  user,
  name: 'Morning digest',
  prompt: 'Summarize my inbox',
  agent_id: 'agent_test',
  cadence: { frequency: 'daily' as const, hour: 8, minute: 0 },
  timezone: 'America/New_York',
  target: 'new' as const,
  enabled: true,
  nextRunAt: new Date(Date.now() + DAY),
  ...extra,
});

describe('a chat project that lists an upload', () => {
  it('keeps it for as long as the project lives @scenario:project-attached-upload-is-held', async () => {
    const early = new Date(Date.now() + 3 * DAY);
    const file = await upload({ expiredAt: early, embedded: true });
    const undated = await upload({ embedded: true });
    const project = await methods.createChatProject(owner, { name: 'Docs' });
    const id = project._id!.toString();

    await methods.addChatProjectFile(owner, id, file);
    await methods.addChatProjectFile(owner, id, undated);

    expect((await methods.getOwnedChatProject(owner, id))?.file_ids).toEqual([file, undated]);
    expect(await state(file)).toEqual({ expiredAt: null, retentionHold: early });
    expect(await state(undated)).toEqual({ expiredAt: null, retentionHold: null });
  });
});

describe('a chat project attach that fails', () => {
  it('lists nothing when the hold cannot settle @scenario:project-attach-that-cannot-hold-lists-nothing', async () => {
    const file = await upload({ expiredAt: new Date(Date.now() + DAY), embedded: true });
    const project = await methods.createChatProject(owner, { name: 'Docs' });
    const id = project._id!.toString();
    const bulkWrite = File.bulkWrite.bind(File);
    /** Each pass finds the deadline moved to an instant no earlier pass read, so none can settle. */
    const later = Date.now() + 5 * DAY;
    let moved = 0;
    jest
      .spyOn(File, 'bulkWrite')
      .mockImplementation(((...args: Parameters<typeof bulkWrite>) =>
        File.updateOne(
          { file_id: file },
          { $set: { expiredAt: new Date(later + ++moved) } },
          { timestamps: false },
        ).then(() => bulkWrite(...args))) as unknown as typeof File.bulkWrite);

    await expect(methods.addChatProjectFile(owner, id, file)).rejects.toThrow('did not settle');

    expect((await methods.getOwnedChatProject(owner, id))?.file_ids ?? []).toEqual([]);
  });
});

describe('an agent that references an upload', () => {
  it('keeps it through create, update, a resource upload and a revert @scenario:agent-resource-reference-holds-the-upload', async () => {
    const early = new Date(Date.now() + 3 * DAY);
    const created = await upload({ expiredAt: early });
    const updated = await upload({ expiredAt: early });
    const added = await upload({ expiredAt: early });
    const reverted = await upload({ expiredAt: early });
    const data = agentData({ tool_resources: { file_search: { file_ids: [created] } } });

    await methods.createAgent(data);
    expect(await state(created)).toEqual({ expiredAt: null, retentionHold: early });

    await methods.updateAgent(
      { id: data.id },
      {
        tool_resources: { file_search: { file_ids: [created] }, context: { file_ids: [updated] } },
      },
    );
    expect(await state(updated)).toEqual({ expiredAt: null, retentionHold: early });

    await methods.addAgentResourceFile({
      agent_id: data.id,
      tool_resource: 'execute_code',
      file_id: added,
    });
    expect(await state(added)).toEqual({ expiredAt: null, retentionHold: early });

    await methods.updateAgent(
      { id: data.id },
      { tool_resources: { ocr: { file_ids: [reverted] } } },
    );
    await methods.updateAgent({ id: data.id }, { tool_resources: {} });
    // Dated again, as an upload a released holder left behind is, before the version returns.
    await File.updateOne(
      { file_id: reverted },
      { $set: { expiredAt: early }, $unset: { retentionHold: 1 } },
      { timestamps: false },
    );
    const withReverted = (await methods.getAgent({ id: data.id }, {}))?.versions?.findIndex(
      (version) => version.tool_resources?.ocr?.file_ids?.includes(reverted),
    );
    expect(withReverted).toBeGreaterThanOrEqual(0);

    await methods.revertAgentVersion({ id: data.id }, withReverted as number);
    expect(await state(reverted)).toEqual({ expiredAt: null, retentionHold: early });
  });

  it('leaves the uploads made for it and other owners uploads to their own rules @scenario:agent-own-uploads-keep-their-retention', async () => {
    const early = new Date(Date.now() + 3 * DAY);
    const own = await upload({ expiredAt: early, context: 'agents' });
    const foreign = await upload({ expiredAt: early, user: new mongoose.Types.ObjectId() });

    await methods.createAgent(
      agentData({ tool_resources: { file_search: { file_ids: [own, foreign] } } }),
    );

    expect(await state(own)).toEqual({ expiredAt: early, retentionHold: null });
    expect(await state(foreign)).toEqual({ expiredAt: early, retentionHold: null });
  });

  it('keeps an upload the sweep read before the agent referenced it @scenario:agent-saved-between-snapshot-and-claim-keeps-the-upload', async () => {
    const file = await upload({ expiredAt: new Date(Date.now() - 1000) });
    const seen = await File.findOne({ file_id: file }).lean();
    const claim = {
      file_id: file,
      userId: owner,
      tenantId: null,
      token: randomUUID(),
      updatedAt: seen?.updatedAt,
      expiredAt: seen?.expiredAt,
    };

    await methods.createAgent(agentData({ tool_resources: { file_search: { file_ids: [file] } } }));

    expect(await methods.acquireFileDeletion(claim)).toBeNull();
    expect((await state(file)).expiredAt).toBeNull();
  });
});

describe('a schedule that attaches an upload', () => {
  it('keeps it for as long as the schedule lives @scenario:schedule-attachment-holds-the-upload', async () => {
    const early = new Date(Date.now() + 3 * DAY);
    const created = await upload({ expiredAt: early });
    const slotted = await upload({ expiredAt: early });
    const edited = await upload({ expiredAt: early });
    const refused = await upload({ expiredAt: early });

    await methods.createSchedule(scheduleData({ file_ids: [created] }));
    expect(await state(created)).toEqual({ expiredAt: null, retentionHold: early });

    expect(await methods.createScheduleWithSlot(scheduleData({ file_ids: [slotted] }), 2)).not.toBe(
      'limit',
    );
    expect(await state(slotted)).toEqual({ expiredAt: null, retentionHold: early });

    const existing = scheduleData();
    await methods.createSchedule(existing);
    await methods.updateScheduleById(existing.id, user, { file_ids: [edited] });
    expect(await state(edited)).toEqual({ expiredAt: null, retentionHold: early });

    expect(await methods.createScheduleWithSlot(scheduleData({ file_ids: [refused] }), 0)).toBe(
      'limit',
    );
    expect(await state(refused)).toEqual({ expiredAt: early, retentionHold: null });
  });
});
