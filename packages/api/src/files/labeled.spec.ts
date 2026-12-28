import { Readable } from 'stream';
import { createLabeledImageHandler, createLabeledImageReadFile, streamToBuffer } from './labeled';

function mockRes() {
  return {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
    setHeader: jest.fn(),
    send: jest.fn().mockReturnThis(),
    headersSent: false,
  };
}

const configurableWatermark = {
  enabled: true,
  userConfigurable: true,
  text: { en: '{{0}} Generated', nl: 'Gemaakt met {{0}}' },
  color: 'whiteTransparent',
  size: 'large',
  position: 'bottom-right' as const,
};

describe('createLabeledImageHandler', () => {
  const apply = jest.fn();
  const readFile = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    readFile.mockResolvedValue(Buffer.from('original'));
    apply.mockResolvedValue({
      buffer: Buffer.from('labeled-png'),
      type: 'image/png',
    });
  });

  it('returns 404 when a generated file is not an image', async () => {
    const handler = createLabeledImageHandler({ readFile, applyImageWatermark: apply });
    const res = mockRes();
    await handler(
      {
        config: { fileConfig: { imageGeneration: { watermark: configurableWatermark } } },
        fileAccess: {
          file: {
            filename: 'gen.json',
            type: 'application/json',
            context: 'image_generation',
          },
        },
        query: {},
      } as never,
      res as never,
    );
    expect(res.status).toHaveBeenCalledWith(404);
    expect(apply).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
  });

  it('returns 404 when the file is not a generated image', async () => {
    const handler = createLabeledImageHandler({ readFile, applyImageWatermark: apply });
    const res = mockRes();
    await handler(
      {
        config: { fileConfig: { imageGeneration: { watermark: configurableWatermark } } },
        fileAccess: {
          file: {
            filename: 'upload.png',
            type: 'image/png',
            context: 'message_attachment',
          },
        },
        query: {},
      } as never,
      res as never,
    );
    expect(res.status).toHaveBeenCalledWith(404);
    expect(apply).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
  });

  it('returns 404 when the watermark is locked', async () => {
    const handler = createLabeledImageHandler({ readFile, applyImageWatermark: apply });
    const res = mockRes();
    await handler(
      {
        config: { fileConfig: { imageGeneration: { watermark: { enabled: true } } } },
        fileAccess: { file: { filename: 'a.png' } },
        query: {},
      } as never,
      res as never,
    );
    expect(res.status).toHaveBeenCalledWith(404);
    expect(apply).not.toHaveBeenCalled();
  });

  it('composites a labeled PNG for a user-configurable watermark', async () => {
    const handler = createLabeledImageHandler({ readFile, applyImageWatermark: apply });
    const res = mockRes();
    await handler(
      {
        config: { fileConfig: { imageGeneration: { watermark: configurableWatermark } } },
        fileAccess: {
          file: {
            filename: 'gen.png',
            type: 'image/png',
            context: 'image_generation',
          },
        },
        query: {
          color: 'black',
          size: 'small',
          position: 'topLeft',
          language: 'nl',
          download: '1',
        },
      } as never,
      res as never,
    );

    expect(apply).toHaveBeenCalledWith(
      Buffer.from('original'),
      expect.objectContaining({
        color: 'black',
        size: 'small',
        position: 'top-left',
        language: 'nl',
        userConfigurable: true,
      }),
    );
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.send).toHaveBeenCalledWith(Buffer.from('labeled-png'));
    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'image/png');
    expect(res.setHeader).toHaveBeenCalledWith('X-Content-Type-Options', 'nosniff');
    expect(res.setHeader).toHaveBeenCalledWith(
      'Content-Disposition',
      'attachment; filename="gen-labeled.png"; filename*=UTF-8\'\'gen-labeled.png',
    );
  });

  it('uses the configured language when the request omits one', async () => {
    const handler = createLabeledImageHandler({ readFile, applyImageWatermark: apply });
    const res = mockRes();
    await handler(
      {
        config: {
          fileConfig: {
            imageGeneration: {
              watermark: { ...configurableWatermark, language: 'nl' },
            },
          },
        },
        fileAccess: {
          file: { filename: 'gen.png', type: 'image/png', context: 'image_generation' },
        },
        query: {},
      } as never,
      res as never,
    );
    expect(apply).toHaveBeenCalledWith(
      expect.any(Buffer),
      expect.objectContaining({ language: 'nl' }),
    );
  });

  it('falls back to English when only one label text is configured', async () => {
    const handler = createLabeledImageHandler({ readFile, applyImageWatermark: apply });
    const res = mockRes();
    await handler(
      {
        config: {
          fileConfig: {
            imageGeneration: {
              watermark: { enabled: true, userConfigurable: true, text: 'AI-generated' },
            },
          },
        },
        fileAccess: {
          file: { filename: 'gen.png', type: 'image/png', context: 'image_generation' },
        },
        query: { language: 'nl' },
      } as never,
      res as never,
    );
    expect(apply).toHaveBeenCalledWith(
      expect.any(Buffer),
      expect.objectContaining({ language: 'en' }),
    );
  });

  it('composites a labeled image when userConfigurable is optional', async () => {
    const handler = createLabeledImageHandler({ readFile, applyImageWatermark: apply });
    const res = mockRes();
    await handler(
      {
        config: {
          fileConfig: {
            imageGeneration: {
              watermark: { enabled: true, userConfigurable: 'optional', text: 'AI-generated' },
            },
          },
        },
        fileAccess: {
          file: { filename: 'gen.png', type: 'image/png', context: 'image_generation' },
        },
        query: {},
      } as never,
      res as never,
    );
    expect(res.status).toHaveBeenCalledWith(200);
    expect(apply).toHaveBeenCalled();
  });
});

describe('createLabeledImageReadFile', () => {
  it('reads the stored file through the source download stream', async () => {
    const getDownloadStream = jest
      .fn()
      .mockResolvedValue(Readable.from([Buffer.from('png-bytes')]));
    const readFile = createLabeledImageReadFile({
      getStrategyFunctions: () => ({ getDownloadStream }),
      resolveDownloadPath: () => '/images/gen.png',
    });

    await expect(
      readFile({} as never, { source: 'local', filepath: '/images/gen.png' }),
    ).resolves.toEqual(Buffer.from('png-bytes'));
    expect(getDownloadStream).toHaveBeenCalledWith({}, '/images/gen.png');
  });

  it('rejects a stream that exceeds the labeled image size cap', async () => {
    const stream = Readable.from([Buffer.alloc(8), Buffer.alloc(8)]);
    await expect(streamToBuffer(stream, 10)).rejects.toThrow('File is too large');
  });

  it('rejects a source that cannot be read', async () => {
    const readFile = createLabeledImageReadFile({
      getStrategyFunctions: () => ({}),
      resolveDownloadPath: () => '/images/gen.png',
    });

    await expect(readFile({} as never, { source: 'local' })).rejects.toThrow(
      'File source cannot be read',
    );
  });
});
