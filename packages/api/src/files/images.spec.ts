import sharp from 'sharp';
import { FileContext } from 'librechat-data-provider';
import { base64ToBuffer, saveBase64Image, uploadImageBuffer } from './images';

const makePng = () =>
  sharp({
    create: { width: 16, height: 16, channels: 4, background: { r: 1, g: 2, b: 3, alpha: 1 } },
  })
    .png()
    .toBuffer();

const baseDeps = () => {
  const saveBuffer = jest.fn(async ({ fileName }: { fileName: string }) => `/images/${fileName}`);
  const deleteFile = jest.fn(async () => undefined);
  const createFile = jest.fn(async (doc: Record<string, unknown>) => doc);
  const recordExists = jest.fn(async () => false);
  const logger = { error: jest.fn() };
  return {
    saveBuffer,
    deleteFile,
    deps: {
      getRetentionExpiry: jest.fn(async () => ({})),
      getFileStrategy: jest.fn(() => 'local'),
      getStrategyFunctions: jest.fn(() => ({ saveBuffer, deleteFile })),
      getStorageMetadata: jest.fn(() => ({})),
      createFile,
      recordExists,
      logger,
      createId: jest.fn(() => 'generated-id'),
    },
  };
};

describe('files/images', () => {
  it('resolves llmDeliveryPath for generated image buffers and omits it for avatars', async () => {
    const png = await makePng();
    const { deps } = baseDeps();
    const resizeAndConvert = jest.fn();

    const generated = (await uploadImageBuffer(
      {
        req: {
          user: { id: 'user-1' },
          body: { endpoint: 'openAI' },
          config: {
            fileConfig: {
              endpoints: {
                openAI: { defaultLLMDeliveryPath: { overrides: { 'image/*': 'none' } } },
              },
            },
          } as never,
        },
        context: FileContext.image_generation,
        resize: false,
        metadata: {
          buffer: png,
          width: 16,
          height: 16,
          bytes: png.length,
          filename: 'chart.png',
          file_id: 'img-1',
        },
      },
      { ...deps, resizeAndConvert },
    )) as Record<string, unknown>;

    expect(generated.llmDeliveryPath).toBe('none');
    expect(generated.filename).toBe('chart.png');

    const avatar = (await uploadImageBuffer(
      {
        req: { user: { id: 'user-1' }, config: {} as never },
        context: FileContext.avatar,
        resize: false,
        metadata: {
          buffer: png,
          width: 16,
          height: 16,
          bytes: png.length,
          filename: 'avatar.png',
          type: 'image/png',
          file_id: 'avatar-1',
        },
      },
      { ...deps, resizeAndConvert },
    )) as Record<string, unknown>;

    expect(avatar.llmDeliveryPath).toBeUndefined();
  });

  it('caps storageFileName for long filenames while preserving record.filename', async () => {
    const png = await makePng();
    const { deps, saveBuffer } = baseDeps();
    const resizeAndConvert = jest.fn();
    const longFilename = `${'a'.repeat(220)}.png`;
    const fileId = '12345678-1234-4321-8123-123456789abc';

    const saved = (await uploadImageBuffer(
      {
        req: { user: { id: 'user-1' }, config: {} as never },
        context: FileContext.image_generation,
        resize: false,
        metadata: {
          buffer: png,
          width: 16,
          height: 16,
          bytes: png.length,
          filename: longFilename,
          file_id: fileId,
          type: 'image/png',
        },
      },
      { ...deps, resizeAndConvert },
    )) as Record<string, unknown>;

    expect(saved.filename).toBe(longFilename);
    const savedArg = saveBuffer.mock.calls[0][0];
    expect(Buffer.byteLength(savedArg.fileName, 'utf8')).toBeLessThanOrEqual(255);
    expect(savedArg.fileName.startsWith(`${fileId}-`)).toBe(true);
    expect(savedArg.fileName.endsWith('.png')).toBe(true);
  });

  it('records the image an area edit was made from', async () => {
    const png = await makePng();
    const { deps } = baseDeps();
    const resizeImageBuffer = jest.fn(async (buffer: Buffer) => ({
      buffer,
      bytes: buffer.length,
      width: 16,
      height: 16,
      type: 'image/png',
    }));

    const saved = (await saveBase64Image(
      `data:image/png;base64,${png.toString('base64')}`,
      {
        req: { user: { id: 'user-1' }, config: {} as never },
        filename: 'render',
        context: FileContext.image_generation,
        editedFrom: 'source-id',
      },
      { ...deps, resizeImageBuffer, getExtension: () => 'png' },
    )) as Record<string, unknown>;

    expect(saved).toMatchObject({ user: 'user-1', metadata: { editedFrom: 'source-id' } });
  });

  it('resolves llmDeliveryPath in saveBase64Image and cleans up storage on record failure', async () => {
    const png = await makePng();
    const url = `data:image/png;base64,${png.toString('base64')}`;
    const { deps, deleteFile } = baseDeps();
    const resizeImageBuffer = jest.fn(async (buffer: Buffer) => ({
      buffer,
      bytes: buffer.length,
      width: 16,
      height: 16,
      type: 'image/png',
    }));
    const getExtension = (mimeType: string) => (mimeType === 'image/png' ? 'png' : null);

    const saved = (await saveBase64Image(
      url,
      {
        req: { user: { id: 'user-1' }, config: {} as never },
        file_id: 'b64-1',
        filename: 'render',
        endpoint: 'openAI',
        context: FileContext.image_generation,
      },
      { ...deps, resizeImageBuffer, getExtension },
    )) as Record<string, unknown>;

    expect(saved).toMatchObject({
      file_id: 'b64-1',
      filename: 'b64-1-render.png',
      originalName: 'render.png',
      type: 'image/png',
      llmDeliveryPath: 'provider',
    });

    deps.createFile.mockRejectedValueOnce(new Error('db write failed'));
    await expect(
      saveBase64Image(
        url,
        {
          req: { user: { id: 'user-1' }, config: {} as never },
          file_id: 'b64-2',
          filename: 'render',
          endpoint: 'openAI',
          context: FileContext.image_generation,
        },
        { ...deps, resizeImageBuffer, getExtension },
      ),
    ).rejects.toThrow('db write failed');

    expect(deleteFile).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ file_id: 'b64-2', filepath: '/images/b64-2-render.png' }),
    );
  });

  it('rejects empty base64 payloads', () => {
    expect(() => base64ToBuffer('data:image/png;base64,')).toThrow(
      'Failed to convert base64 to buffer: Invalid base64 string',
    );
  });
});
