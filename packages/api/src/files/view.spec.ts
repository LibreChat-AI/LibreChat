import sharp from 'sharp';
import { FileContext } from 'librechat-data-provider';
import type { TFile } from 'librechat-data-provider';
import type { ImagePersistenceRequest, SaveBase64ImageDeps } from './images';
import { buildPictureResult, preparePicture } from './view';
import { PictureServiceError } from './upload/errors';
import { resizeImageBuffer } from './resize';
import { deliverImages } from './delivery';
import { saveBase64Image } from './images';
import * as pictures from './pictures';

const expiredAt = new Date('2027-02-01T00:00:00Z');
const req: ImagePersistenceRequest = {
  user: { id: 'user-1', tenantId: 'tenant-1' },
  config: { fileConfig: { imageGeneration: { percentage: 10, watermark: { enabled: true } } } },
} as unknown as ImagePersistenceRequest;

/** Real storage of a picture, with a map for the bucket and one for the records. */
function store(failures = 0) {
  const stored = new Map<string, Buffer>();
  const records = new Map<string, Record<string, unknown>>();
  let left = failures;
  const saveBuffer = jest.fn(async ({ fileName, buffer }: { fileName: string; buffer: Buffer }) => {
    if (left > 0) {
      left -= 1;
      throw new Error('storage is away');
    }
    stored.set(fileName, buffer);
    return `/images/user-1/${fileName}`;
  });
  const deps = {
    getRetentionExpiry: async () => ({ expiredAt }),
    getFileStrategy: () => 'local',
    getStrategyFunctions: () => ({ saveBuffer, deleteFile: jest.fn() }),
    getStorageMetadata: () => ({}),
    resizeImageBuffer,
    getExtension: () => 'png',
    createFile: async (record: Record<string, unknown>) => {
      records.set(String(record.file_id), record);
      return record as unknown as TFile;
    },
    recordExists: async () => false,
    logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
  } as unknown as SaveBase64ImageDeps<TFile>;
  return {
    stored,
    records,
    saveBuffer,
    save: (url: string, params: Parameters<typeof saveBase64Image>[1]) =>
      saveBase64Image<TFile>(url, params, deps),
  };
}

const png = (background: string, width = 300) =>
  sharp({ create: { width, height: 200, channels: 3, background } })
    .png()
    .toBuffer();

/** One answer that reads pictures. `run` stays the same when it goes on after a pause. */
function answering(place: ReturnType<typeof store>, run = 'answer-1', user = 'user-1') {
  const artifactPromises: Promise<unknown>[] = [];
  const emit = jest.fn();
  const queueGeneratedFile = jest.fn();
  return {
    emit,
    artifactPromises,
    queueGeneratedFile,
    async read(bytes: Buffer, call: string, name = 'workspace/shots/after.png') {
      const prepared = await preparePicture(bytes, { longest: 2000 });
      if (!prepared.ok) {
        throw new Error(prepared.error.code);
      }
      const output = {
        name: 'read_file',
        tool_call_id: call,
        ...buildPictureResult(name, prepared.value),
      };
      await deliverImages({
        data: { output },
        req: { ...req, user: { ...req.user, id: user } },
        metadata: { run_id: run, thread_id: 'chat-1' },
        ownership: { agentId: 'agent-1', stepId: 'step-1' },
        artifactPromises,
        queueGeneratedFile,
        save: place.save,
        createId: () => 'unused',
        emit,
      });
      return output;
    },
  };
}

describe('a picture that an agent looked at', () => {
  it('is stored as the model got it, like a generated one but never sent anywhere again', async () => {
    const place = store();
    const answer = answering(place);
    const bytes = await png('#112233');
    const output = await answer.read(bytes, 'call-1');
    await Promise.all(answer.artifactPromises);

    expect([...place.stored.values()][0].equals(bytes)).toBe(true);
    expect([...place.records.values()]).toEqual([
      expect.objectContaining({
        user: 'user-1',
        tenantId: 'tenant-1',
        context: FileContext.viewed_image,
        originalName: 'after.png',
        type: 'image/png',
        width: 300,
        height: 200,
        llmDeliveryPath: 'none',
        expiredAt,
      }),
    ]);
    expect(answer.emit).toHaveBeenCalledWith(
      expect.objectContaining({
        viewed: true,
        agentId: 'agent-1',
        stepId: 'step-1',
        toolCallId: 'call-1',
        messageId: 'answer-1',
        conversationId: 'chat-1',
      }),
    );
    expect(answer.queueGeneratedFile).not.toHaveBeenCalled();
    expect(output.content).toContain('Image: workspace/shots/after.png');
  });

  it('is stored and shown once per answer, however often and under whatever name it is read', async () => {
    const place = store();
    const answer = answering(place);
    const [before, after] = await Promise.all([png('#111111'), png('#eeeeee')]);
    await Promise.all([
      answer.read(before, 'call-1', 'workspace/before.png'),
      answer.read(before, 'call-2', 'workspace/copy.png'),
      answer.read(after, 'call-3'),
      answer.read(before, 'call-4', 'workspace/before.png'),
    ]);
    await Promise.all(answer.artifactPromises);

    expect(place.saveBuffer).toHaveBeenCalledTimes(2);
    expect(place.records.size).toBe(2);
    expect(answer.emit).toHaveBeenCalledTimes(2);
  });

  it('is one file when only the metadata of two copies differs', async () => {
    const place = store();
    const answer = answering(place);
    const picture = sharp(await png('#336699'));
    await answer.read(
      await picture
        .clone()
        .withExif({ IFD0: { Model: 'One' } })
        .toBuffer(),
      'call-1',
    );
    await answer.read(
      await picture
        .clone()
        .withExif({ IFD0: { Model: 'Two' } })
        .toBuffer(),
      'call-2',
    );
    await Promise.all(answer.artifactPromises);

    expect(place.records.size).toBe(1);
    expect(place.stored.size).toBe(1);
  });

  it('keeps its record when the answer goes on after a pause, and gets its own in the next answer', async () => {
    const place = store();
    const bytes = await png('#445566');
    for (const [answer, name] of [
      [answering(place), 'workspace/after.png'],
      [answering(place), 'workspace/copy.png'],
      [answering(place, 'answer-2'), 'workspace/after.png'],
    ] as const) {
      await answer.read(bytes, 'call-1', name);
      await Promise.all(answer.artifactPromises);
    }

    expect(place.stored.size).toBe(2);
    expect(place.records.size).toBe(2);
  });

  it('has an id of its own for each person, also for the same picture in an answer of the same id', async () => {
    const place = store();
    const bytes = await png('#556677');
    for (const user of ['user-1', 'user-2']) {
      const answer = answering(place, 'answer-1', user);
      await answer.read(bytes, 'call-1');
      await Promise.all(answer.artifactPromises);
    }

    expect([...place.records.values()].map((record) => record.user)).toEqual(['user-1', 'user-2']);
  });

  it('that could not be stored is tried again with the next read, and the model has it anyway', async () => {
    const place = store(1);
    const answer = answering(place);
    const bytes = await png('#778899');
    const output = await answer.read(bytes, 'call-1');
    expect(await Promise.all(answer.artifactPromises)).toEqual([null]);
    expect(output.artifact.content).toHaveLength(1);
    expect(answer.emit).not.toHaveBeenCalled();

    await answer.read(bytes, 'call-2');
    await Promise.all(answer.artifactPromises);
    expect(answer.emit).toHaveBeenCalledTimes(1);
  });
});

describe('preparePicture', () => {
  afterEach(() => jest.restoreAllMocks());

  it('does not wait for the work on a picture when the run is stopped', async () => {
    const input = await png('#000000');
    const stop = new AbortController();
    jest.spyOn(pictures, 'inspectPicture').mockImplementation(() => {
      stop.abort();
      return new Promise(() => undefined);
    });

    await expect(preparePicture(input, { longest: 2000 }, stop.signal)).rejects.toBe(
      stop.signal.reason,
    );
    await expect(preparePicture(input, { longest: 2000 }, stop.signal)).rejects.toBe(
      stop.signal.reason,
    );
    expect(pictures.inspectPicture).toHaveBeenCalledTimes(1);
  });

  it('says when nobody can look at the picture now', async () => {
    jest.spyOn(pictures, 'inspectPicture').mockRejectedValue(new PictureServiceError('BUSY'));
    expect(await preparePicture(await png('#000000'), { longest: 2000 })).toEqual({
      ok: false,
      error: { code: 'unavailable' },
    });
  });

  it.each([
    ['text', Buffer.from('not a picture at all'), 'not_a_picture'],
    ['a header alone', Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), 'damaged'],
  ])('refuses %s', async (_label, bytes, code) => {
    expect(await preparePicture(bytes, { longest: 2000 })).toEqual({ ok: false, error: { code } });
  });
});
