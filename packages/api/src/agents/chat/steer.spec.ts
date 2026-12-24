import { randomUUID } from 'node:crypto';
import { ContentTypes, SteerEvents, resolveSkillLearningConfig } from 'librechat-data-provider';
import type { PostToolBatchHookInput } from '@librechat/agents';
import type { FileRecord } from '@librechat/data-schemas';
import type { SteerQueueItem } from '~/stream/interfaces/IJobStore';
import type { SkillLearningState } from '~/skills/learning';
import type { SteerClient, SteerSupport } from './steer';
import {
  applySteer,
  wireSteering,
  admitSteerFiles,
  stripSteerFiles,
  rollbackSteerFiles,
} from './steer';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { GenerationJobManager } from '~/stream/GenerationJobManager';
import { states } from '~/skills/learning/state';

jest.spyOn(console, 'log').mockImplementation();

const signal = new AbortController().signal;
const batch: PostToolBatchHookInput = {
  hook_event_name: 'PostToolBatch',
  runId: 'run-1',
  entries: [],
};
const everything: SteerSupport = {
  steering: () => true,
  preempt: () => true,
  terminal: () => true,
};

function file(file_id: string): FileRecord {
  return {
    file_id,
    user: 'user-1',
    object: 'file',
    type: 'image/png',
    source: 'local',
    filename: `${file_id}.png`,
    filepath: `/uploads/${file_id}.png`,
    bytes: 10,
    usage: 0,
  };
}

const steer = (fields: Partial<SteerQueueItem> = {}): SteerQueueItem => ({
  steerId: 's1',
  text: 'look here',
  userId: 'user-1',
  createdAt: 5,
  ...fields,
});

/** A chat client's steering state; its methods call the module as `client.js` does. */
function createClient(fields: Partial<SteerClient> = {}): SteerClient {
  const client: SteerClient = {
    options: { endpoint: 'openAI' },
    jobCreatedAt: 7,
    responseMessageId: 'response',
    conversationId: 'conversation',
    contentParts: [{ type: ContentTypes.TEXT, text: 'so far' }],
    steerOffsetState: { offset: 0 },
    appliedSteerParts: new Map(),
    admittedSteerAttachments: new Map(),
    turnSharedAttachmentFiles: [],
    attachmentMemoryContext: { attachments: [] },
    activityPhaseWiring: { drop: jest.fn() },
    assertTurnAttachmentLimits: jest.fn(),
    resolveTurnAttachments: (files) => files,
    addFileContextToMessage: async () => undefined,
    processAttachments: async (_message, files) => files,
    applySteerPart: (streamId, item) => applySteer(client, GenerationJobManager, streamId, item),
    stripSteerAttachmentRefs: (streamId, item) =>
      stripSteerFiles(client, GenerationJobManager, streamId, item),
    admitSteerAttachments: (files, steerId) => admitSteerFiles(client, files, steerId),
    rollbackSteerAttachmentAdmission: (steerId) => rollbackSteerFiles(client, steerId),
    ...fields,
  };
  return client;
}

describe('applySteer', () => {
  it('appends the part, shifts later indices and emits it durably', async () => {
    const client = createClient();
    const emitChunk = jest.fn().mockResolvedValue(undefined);
    const item = steer({ clientSteerId: 'c1', files: [{ file_id: 'f1' }], quotes: ['quoted'] });

    await applySteer(client, { emitChunk }, 'stream', item);

    const part = {
      type: 'steer',
      steer: 'look here',
      steerId: 's1',
      clientSteerId: 'c1',
      createdAt: 5,
      files: [{ file_id: 'f1' }],
      quotes: ['quoted'],
    };
    expect(client.contentParts[1]).toEqual(part);
    expect(client.steerOffsetState.offset).toBe(1);
    expect(client.appliedSteerParts.get('s1')).toEqual({ index: 1, part });
    expect(client.activityPhaseWiring?.drop).toHaveBeenCalledTimes(1);
    const [streamId, event, options] = emitChunk.mock.calls[0];
    expect(streamId).toBe('stream');
    expect(options).toEqual({ durable: true, expectedCreatedAt: 7, deliveredSteer: item });
    /* Serialized, since the order of the keys is part of what clients receive. */
    expect(JSON.stringify(event)).toBe(
      JSON.stringify({
        event: SteerEvents.ON_STEER_APPLIED,
        data: {
          steerId: 's1',
          clientSteerId: 'c1',
          index: 1,
          part,
          responseMessageId: 'response',
          conversationId: 'conversation',
        },
      }),
    );
  });

  it('takes the part back out and keeps the phase when the durable write fails', async () => {
    const client = createClient();
    const failure = new Error('write failed');
    const emitChunk = jest.fn().mockRejectedValue(failure);

    await expect(applySteer(client, { emitChunk }, 'stream', steer())).rejects.toBe(failure);

    expect(client.contentParts).toEqual([{ type: 'text', text: 'so far' }]);
    expect(client.steerOffsetState.offset).toBe(0);
    expect(client.appliedSteerParts.size).toBe(0);
    expect(client.activityPhaseWiring?.drop).not.toHaveBeenCalled();
  });
});

describe('admitSteerFiles and rollbackSteerFiles', () => {
  it('changes nothing when the turn is over its limits', () => {
    const shared = [file('earlier')];
    const history = new Set(['f1']);
    const client = createClient({
      turnSharedAttachmentFiles: shared,
      turnHistoricalAttachmentIds: history,
      assertTurnAttachmentLimits: () => {
        throw new Error('over the limit');
      },
    });

    expect(() => admitSteerFiles(client, [file('f1')], 's1')).toThrow('over the limit');

    expect(client.turnSharedAttachmentFiles).toBe(shared);
    expect(shared).toHaveLength(1);
    expect(client.turnHistoricalAttachmentIds).toBe(history);
    expect(client.turnSteerAttachmentHistory).toBeUndefined();
    expect(client.attachmentMemoryContext?.attachments).toEqual([]);
    expect(client.admittedSteerAttachments.size).toBe(0);
  });

  it('marks the turn for skill learning when files arrive, even over the limits', () => {
    const req = {};
    const learning: SkillLearningState = {
      config: resolveSkillLearningConfig(),
      temporary: false,
      origin: {},
      ledger: new Map(),
      slots: new Set(),
      applied: new Set(),
      shared: new Map(),
    };
    states.set(req, learning);
    const client = createClient({
      options: { endpoint: 'openAI', req },
      assertTurnAttachmentLimits: () => {
        throw new Error('over the limit');
      },
    });

    expect(() => admitSteerFiles(client, [], 's1')).toThrow('over the limit');
    expect(learning.taint).toBeUndefined();

    expect(() => admitSteerFiles(client, [file('f1')], 's2')).toThrow('over the limit');
    expect(learning.taint).toBe('files');
  });

  it('keeps one occurrence of a file two steers brought when one of them rolls back', () => {
    const shared = file('f1');
    const client = createClient({ turnHistoricalAttachmentIds: new Set(['f1']) });
    admitSteerFiles(client, [shared], 'first');
    admitSteerFiles(client, [shared], 'second');
    expect(client.turnSharedAttachmentFiles).toEqual([shared, shared]);

    rollbackSteerFiles(client, 'second');

    expect(client.turnSharedAttachmentFiles).toEqual([shared]);
    expect(client.attachmentMemoryContext?.attachments).toEqual([shared]);
    expect([...(client.turnHistoricalAttachmentIds ?? [])]).toEqual([]);

    rollbackSteerFiles(client, 'first');

    expect(client.turnSharedAttachmentFiles).toEqual([]);
    expect([...(client.turnHistoricalAttachmentIds ?? [])]).toEqual(['f1']);
  });
});

describe('wireSteering', () => {
  const getFiles = jest.fn(async () => [file('f1')]);

  beforeEach(() => {
    GenerationJobManager.configure({
      jobStore: new InMemoryJobStore({ ttlAfterComplete: 60000 }),
      eventTransport: new InMemoryEventTransport(),
      isRedis: false,
      cleanupOnComplete: false,
    });
    GenerationJobManager.initialize();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await GenerationJobManager.destroy();
  });

  const requestUser = {
    _id: 'user-1',
    id: 'user-1',
    email: 'a@b.c',
    role: 'USER',
    provider: 'local',
    emailVerified: true,
  };

  /** Drains a queued steer that has a file, noting how many files the turn counts as it goes. */
  async function drain(encode: () => void) {
    const streamId = `steer-${randomUUID()}`;
    const job = await GenerationJobManager.createJob(streamId, 'user-1');
    await GenerationJobManager.steering.enqueue(streamId, steer({ files: [{ file_id: 'f1' }] }));
    const counted: string[] = [];
    const note = (step: string) =>
      counted.push(`${step}: ${client.turnSharedAttachmentFiles?.length}`);
    const client = createClient({
      options: { endpoint: 'openAI', req: { user: requestUser } },
      jobCreatedAt: job.createdAt,
      processAttachments: async (_message, files) => {
        note('encode');
        encode();
        return files;
      },
    });
    const emitChunk = GenerationJobManager.emitChunk.bind(GenerationJobManager);
    jest.spyOn(GenerationJobManager, 'emitChunk').mockImplementation((...args) => {
      note('emit');
      return emitChunk(...args);
    });
    const wiring = wireSteering(client, streamId, { support: everything, getFiles });
    const output = await wiring?.hook(batch, signal);
    return { client, counted, output };
  }

  it('keeps the files of a steer whose media was encoded', async () => {
    const { client, counted } = await drain(() => undefined);

    expect(counted).toEqual(['emit: 0', 'encode: 1']);
    expect(client.turnSharedAttachmentFiles).toHaveLength(1);
    expect(client.admittedSteerAttachments.size).toBe(0);
    expect(client.contentParts[1]).toHaveProperty('files');
  });

  it('gives the files back, then re-emits the part without them, when encoding fails', async () => {
    const { client, counted, output } = await drain(() => {
      throw new Error('encode failed');
    });

    expect(counted).toEqual(['emit: 0', 'encode: 1', 'emit: 0']);
    expect(client.admittedSteerAttachments.size).toBe(0);
    expect(client.contentParts[1]).not.toHaveProperty('files');
    expect(output).toEqual({
      injectedMessages: [{ role: 'user', content: 'look here', source: 'steer' }],
    });
  });

  it('wires nothing without a stream or SDK support', () => {
    const client = createClient();
    const off = { ...everything, steering: () => false };
    expect(wireSteering(client, undefined, { support: everything, getFiles })).toBeUndefined();
    expect(wireSteering(client, '', { support: everything, getFiles })).toBeUndefined();
    expect(wireSteering(client, 'stream', { support: off, getFiles })).toBeUndefined();
  });

  it('adds each optional boundary only where the SDK supports it', () => {
    const client = createClient();
    const keys = (support: SteerSupport) =>
      Object.keys(wireSteering(client, 'stream', { support, getFiles }) ?? {}).sort();
    expect(keys(everything)).toEqual(['hook', 'preemptHook', 'preemption', 'terminalHook']);
    expect(keys({ ...everything, preempt: () => false })).toEqual(['hook', 'terminalHook']);
    expect(keys({ ...everything, terminal: () => false })).toEqual([
      'hook',
      'preemptHook',
      'preemption',
    ]);
  });
});
