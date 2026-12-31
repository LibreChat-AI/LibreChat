const sharp = require('sharp');
const zlib = require('zlib');
const { resolveImageMimeType } = require('@librechat/api');

jest.mock('~/models', () => ({ createFile: jest.fn(async (doc) => doc) }));
jest.mock('~/server/utils/getFileStrategy', () => ({
  getFileStrategy: jest.fn(() => 'local'),
}));
jest.mock('~/server/services/Files/strategies', () => ({
  getStrategyFunctions: jest.fn(() => ({
    saveBuffer: jest.fn(async ({ fileName }) => `/images/user-1/${fileName}`),
  })),
}));
jest.mock('./retention', () => ({
  getRetentionExpiry: jest.fn(async () => ({})),
  getAgentFileRetentionExpiry: jest.fn(async () => ({})),
}));
jest.mock('./Audio/STTService', () => ({ STTService: class {} }));
jest.mock('~/server/services/Tools/credentials', () => ({ loadAuthValues: jest.fn() }));
jest.mock('~/server/services/Config', () => ({ checkCapability: jest.fn() }));
jest.mock('~/server/utils/queue', () => ({ LB_QueueAsyncCall: jest.fn() }));

const db = require('~/models');
const { saveBase64Image, uploadImageBuffer } = require('./process');

const req = {
  user: { id: 'user-1', tenantId: null },
  config: { fileConfig: { imageGeneration: 'high' }, paths: {} },
};

const dataUrl = (mimeType, buffer) => `data:${mimeType};base64,${buffer.toString('base64')}`;

const save = (url) =>
  saveBase64Image(url, {
    req,
    file_id: 'file-1',
    filename: 'tool_img_abc',
    endpoint: 'openAI',
    context: 'image_generation',
  });

/** Inserts an ancillary chunk before IEND. C2PA signers store their manifest in `caBX`. */
const withPngChunk = (png, chunkType, data) => {
  const iend = png.length - 12;
  const typeAndData = Buffer.concat([Buffer.from(chunkType, 'latin1'), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(typeAndData));
  return Buffer.concat([png.subarray(0, iend), length, typeAndData, crc, png.subarray(iend)]);
};

const saveWith = (imageGeneration, url, toolName) =>
  saveBase64Image(url, {
    req: { ...req, config: { fileConfig: { imageGeneration }, paths: {} } },
    file_id: 'file-1',
    filename: 'tool_img_abc',
    endpoint: 'openAI',
    context: 'image_generation',
    toolName,
  });

const lastSavedBuffer = () => {
  const { getStrategyFunctions } = require('~/server/services/Files/strategies');
  const { saveBuffer } = getStrategyFunctions.mock.results.at(-1).value;
  return saveBuffer.mock.calls.at(-1)[0].buffer;
};

describe('saveBase64Image records the media type of the bytes it saves', () => {
  it('records PNG for an SVG that sharp rasterizes', async () => {
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40">' +
        '<rect width="80" height="40" fill="red"/></svg>',
    );

    const file = await save(dataUrl('image/svg+xml', svg));

    expect(file.type).toBe('image/png');
    expect(file.type).toBe(resolveImageMimeType(await sharp(lastSavedBuffer()).metadata()));
    expect(file.filename).toBe('file-1-tool_img_abc.png');
    expect(file.originalName).toBe('tool_img_abc.png');
    expect(file.filepath).toBe('/images/user-1/file-1-tool_img_abc.png');
    expect(db.createFile).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'image/png' }),
      true,
    );
  });

  it('leaves a genuine PNG labeled as PNG', async () => {
    const png = await sharp({
      create: { width: 40, height: 20, channels: 4, background: { r: 1, g: 2, b: 3, alpha: 1 } },
    })
      .png()
      .toBuffer();

    const file = await save(dataUrl('image/png', png));

    expect(file.type).toBe('image/png');
    expect(file.filename).toBe('file-1-tool_img_abc.png');
    expect(file.originalName).toBe('tool_img_abc.png');
    expect(file.filepath).toBe('/images/user-1/file-1-tool_img_abc.png');
  });

  it('corrects a WebP mislabeled by the producer as PNG', async () => {
    const webp = await sharp({
      create: { width: 40, height: 20, channels: 3, background: { r: 1, g: 2, b: 3 } },
    })
      .webp()
      .toBuffer();

    const file = await save(dataUrl('image/png', webp));

    expect(file.type).toBe('image/webp');
    expect(file.filename).toBe('file-1-tool_img_abc.webp');
    expect(file.originalName).toBe('tool_img_abc.webp');
    expect(file.filepath).toBe('/images/user-1/file-1-tool_img_abc.webp');
  });
});

describe('saveBase64Image with imageGeneration.keepOriginal', () => {
  const signedPng = async (width = 1024, height = 1024) => {
    const png = await sharp({
      create: { width, height, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .png()
      .toBuffer();
    return withPngChunk(png, 'caBX', Buffer.from('c2pa manifest store'));
  };

  it('stores the bytes unchanged, so the C2PA manifest survives', async () => {
    const png = await signedPng();

    const file = await saveWith({ keepOriginal: true }, dataUrl('image/png', png));

    expect(lastSavedBuffer().equals(png)).toBe(true);
    expect(file).toMatchObject({ type: 'image/png', width: 1024, height: 1024 });
    expect(file.bytes).toBe(png.length);
    expect(file.filename).toBe('file-1-tool_img_abc.png');
  });

  it('takes precedence over percentage and px', async () => {
    const png = await signedPng();

    await saveWith({ keepOriginal: true, px: 256 }, dataUrl('image/png', png));

    expect(lastSavedBuffer().equals(png)).toBe(true);
  });

  it('without it, resizes and re-encodes, which drops the C2PA manifest', async () => {
    const png = await signedPng();

    const file = await saveWith(undefined, dataUrl('image/png', png));

    expect(lastSavedBuffer().includes(Buffer.from('caBX'))).toBe(false);
    expect(file).toMatchObject({ width: 768, height: 768 });
  });

  it('resizes like the default when set to false without percentage or px', async () => {
    const png = await signedPng();

    const file = await saveWith({ keepOriginal: false }, dataUrl('image/png', png));

    expect(file).toMatchObject({ type: 'image/png', width: 768, height: 768 });
  });

  it('records the type of the kept bytes, not the declared one', async () => {
    const webp = await sharp({
      create: { width: 1600, height: 1000, channels: 3, background: { r: 1, g: 2, b: 3 } },
    })
      .webp()
      .toBuffer();

    const file = await saveWith({ keepOriginal: true }, dataUrl('image/png', webp));

    expect(lastSavedBuffer().equals(webp)).toBe(true);
    expect(file.type).toBe('image/webp');
    expect(file.filename).toBe('file-1-tool_img_abc.webp');
  });

  it('still rasterizes an SVG', async () => {
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40">' +
        '<rect width="80" height="40" fill="green"/></svg>',
    );

    const file = await saveWith({ keepOriginal: true }, dataUrl('image/svg+xml', svg));

    expect(file.type).toBe('image/png');
    expect(lastSavedBuffer().equals(svg)).toBe(false);
  });

  it('reports the displayed dimensions of a rotated JPEG', async () => {
    const jpeg = await sharp({
      create: { width: 60, height: 20, channels: 3, background: { r: 1, g: 2, b: 3 } },
    })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();

    const file = await saveWith({ keepOriginal: true }, dataUrl('image/jpeg', jpeg));

    expect(lastSavedBuffer().equals(jpeg)).toBe(true);
    expect(file).toMatchObject({ type: 'image/jpeg', width: 20, height: 60 });
  });
});

describe('saveBase64Image and uploadImageBuffer with imageGeneration.watermark', () => {
  const lightPng = async (width = 1024, height = 1024) =>
    sharp({
      create: { width, height, channels: 3, background: { r: 235, g: 240, b: 245 } },
    })
      .png()
      .withExif({ IFD0: { ImageDescription: 'keep-plain-exif' } })
      .toBuffer();

  const cornerMean = async (buffer, corner) => {
    const meta = await sharp(buffer).metadata();
    const patchW = Math.floor(meta.width / 3);
    const patchH = Math.floor(meta.height / 4);
    const left = corner.endsWith('left') ? 0 : meta.width - patchW;
    const top = corner.startsWith('top') ? 0 : meta.height - patchH;
    const crop = await sharp(buffer)
      .extract({ left, top, width: patchW, height: patchH })
      .toBuffer();
    const stats = await sharp(crop).stats();
    return stats.channels[0].mean;
  };

  it('leaves bytes unchanged when watermark is off by default', async () => {
    const png = await lightPng(512, 512);
    const url = dataUrl('image/png', png);

    await saveWith(undefined, url, 'image_gen_oai');
    const defaultBytes = lastSavedBuffer();

    await saveWith({ watermark: { enabled: false } }, url, 'image_gen_oai');
    const explicitOffBytes = lastSavedBuffer();

    expect(explicitOffBytes.equals(defaultBytes)).toBe(true);
    expect(await cornerMean(defaultBytes, 'bottom-right')).toBeGreaterThan(234);
  });

  it('adds a visible corner pill for a built-in image tool, preserves plain EXIF, and drops C2PA', async () => {
    const png = withPngChunk(await lightPng(1024, 1024), 'caBX', Buffer.from('c2pa manifest'));

    const file = await saveWith(
      { watermark: { enabled: true, text: 'AI-generated', position: 'bottom-right' } },
      dataUrl('image/png', png),
      'image_gen_oai',
    );
    const saved = lastSavedBuffer();
    const meta = await sharp(saved).metadata();

    expect(file).toMatchObject({ type: 'image/png', width: 768, height: 768, bytes: saved.length });
    expect(await cornerMean(saved, 'bottom-right')).toBeLessThan(225);
    expect(await cornerMean(saved, 'top-left')).toBeGreaterThan(234);
    expect(meta.exif?.includes(Buffer.from('keep-plain-exif'))).toBe(true);
    expect(saved.includes(Buffer.from('caBX'))).toBe(false);
  });

  it('skips MCP image tools unless includeMcp is true and never labels code-execution or untagged outputs', async () => {
    const png = await lightPng(512, 512);
    const url = dataUrl('image/png', png);

    await saveWith({ watermark: { enabled: true } }, url, 'render_mcp_studio');
    expect(await cornerMean(lastSavedBuffer(), 'bottom-right')).toBeGreaterThan(234);

    await saveWith({ watermark: { enabled: true, includeMcp: true } }, url, 'render_mcp_studio');
    expect(await cornerMean(lastSavedBuffer(), 'bottom-right')).toBeLessThan(225);

    await saveWith({ watermark: { enabled: true, includeMcp: true } }, url, 'execute_code');
    expect(await cornerMean(lastSavedBuffer(), 'bottom-right')).toBeGreaterThan(234);

    await saveWith({ watermark: { enabled: true, includeMcp: true } }, url, undefined);
    expect(await cornerMean(lastSavedBuffer(), 'bottom-right')).toBeGreaterThan(234);
  });

  it('burns the Dutch label when language is auto and the UI cookie is nl-NL', async () => {
    const png = await lightPng(512, 512);
    const url = dataUrl('image/png', png);
    const text = { en: 'Company', nl: 'Bedrijf' };
    const style = {
      enabled: true,
      text,
      size: 'large',
      color: 'whiteTransparent',
      position: 'bottom-left',
    };

    await saveBase64Image(url, {
      req: {
        ...req,
        cookies: { lang: 'nl-NL' },
        config: {
          fileConfig: { imageGeneration: { watermark: { ...style, language: 'auto' } } },
          paths: {},
        },
      },
      file_id: 'file-auto-nl',
      filename: 'tool_img_auto_nl',
      endpoint: 'openAI',
      context: 'image_generation',
      toolName: 'image_gen_oai',
    });
    const automaticDutch = lastSavedBuffer();

    await saveWith({ watermark: { ...style, language: 'nl' } }, url, 'image_gen_oai');
    const explicitDutch = lastSavedBuffer();

    await saveWith({ watermark: { ...style, language: 'auto' } }, url, 'image_gen_oai');
    const automaticEnglish = lastSavedBuffer();

    expect(automaticDutch.equals(explicitDutch)).toBe(true);
    expect(automaticDutch.equals(automaticEnglish)).toBe(false);
  });

  it('burns the Dutch label from a carried UI language when cookies and headers are absent', async () => {
    const png = await lightPng(512, 512);
    const url = dataUrl('image/png', png);
    const text = { en: 'Company', nl: 'Bedrijf' };
    const style = {
      enabled: true,
      text,
      size: 'large',
      color: 'whiteTransparent',
      position: 'bottom-left',
    };

    await saveBase64Image(url, {
      req: {
        ...req,
        uiLanguage: 'nl-NL',
        config: {
          fileConfig: { imageGeneration: { watermark: { ...style, language: 'auto' } } },
          paths: {},
        },
      },
      file_id: 'file-carried-nl',
      filename: 'tool_img_carried_nl',
      endpoint: 'openAI',
      context: 'image_generation',
      toolName: 'image_gen_oai',
    });
    const carriedDutch = lastSavedBuffer();

    await saveWith({ watermark: { ...style, language: 'nl' } }, url, 'image_gen_oai');
    const explicitDutch = lastSavedBuffer();

    await uploadImageBuffer({
      req: {
        ...req,
        uiLanguage: 'nl-NL',
        config: {
          fileConfig: { imageGeneration: { watermark: { ...style, language: 'auto' } } },
          imageOutputType: 'png',
          paths: {},
        },
      },
      context: 'image_generation',
      resize: false,
      toolName: 'flux',
      metadata: {
        buffer: png,
        width: 512,
        height: 512,
        bytes: png.length,
        filename: 'flux.png',
        type: 'image/png',
        file_id: 'flux-carried-nl',
      },
    });
    const fluxDutch = lastSavedBuffer();

    expect(carriedDutch.equals(explicitDutch)).toBe(true);
    expect(fluxDutch.equals(explicitDutch)).toBe(true);
  });

  it('labels conflicting stored settings only where the watermark applies', async () => {
    const png = await lightPng(512, 512);
    const url = dataUrl('image/png', png);
    const settings = { keepOriginal: true, watermark: { enabled: true } };
    await saveWith(settings, url, 'image_gen_oai');
    expect(await cornerMean(lastSavedBuffer(), 'bottom-right')).toBeLessThan(225);
    await saveWith(settings, url, 'render_mcp_studio');
    expect(lastSavedBuffer().equals(png)).toBe(true);
    await saveWith(
      { keepOriginal: true, watermark: { enabled: true, includeMcp: true } },
      url,
      'render_mcp_studio',
    );
    expect(await cornerMean(lastSavedBuffer(), 'bottom-right')).toBeLessThan(225);
  });

  it('watermarks Stable Diffusion uploads in image_generation context but never avatar uploads', async () => {
    const png = await lightPng(512, 512);
    const watermarkReq = {
      ...req,
      config: {
        fileConfig: { imageGeneration: { watermark: { enabled: true } } },
        imageOutputType: 'png',
        paths: {},
      },
    };

    const generated = await uploadImageBuffer({
      req: watermarkReq,
      context: 'image_generation',
      resize: false,
      toolName: 'stable-diffusion',
      metadata: {
        buffer: png,
        width: 512,
        height: 512,
        bytes: png.length,
        filename: 'sd.png',
        type: 'image/png',
        file_id: 'sd-1',
      },
    });
    const sdSaved = lastSavedBuffer();
    expect(generated.bytes).toBe(sdSaved.length);
    expect(await cornerMean(sdSaved, 'bottom-right')).toBeLessThan(225);

    await uploadImageBuffer({
      req: watermarkReq,
      context: 'avatar',
      resize: false,
      toolName: 'stable-diffusion',
      metadata: {
        buffer: png,
        width: 512,
        height: 512,
        bytes: png.length,
        filename: 'avatar.png',
        type: 'image/png',
        file_id: 'avatar-1',
      },
    });
    expect(lastSavedBuffer().equals(png)).toBe(true);
  });
});

describe('generated image delivery-path resolution', () => {
  it('resolves llmDeliveryPath through normal delivery-path resolution and honors overrides', async () => {
    const png = await sharp({
      create: { width: 16, height: 16, channels: 4, background: { r: 1, g: 2, b: 3, alpha: 1 } },
    })
      .png()
      .toBuffer();

    const defaultFile = await save(dataUrl('image/png', png));
    expect(defaultFile.llmDeliveryPath).toBe('provider');

    const overriddenReq = {
      ...req,
      config: {
        ...req.config,
        fileConfig: {
          ...req.config.fileConfig,
          endpoints: {
            openAI: { defaultLLMDeliveryPath: { overrides: { 'image/*': 'none' } } },
          },
        },
      },
    };
    const overriddenFile = await saveBase64Image(dataUrl('image/png', png), {
      req: overriddenReq,
      file_id: 'file-2',
      filename: 'tool_img_overridden',
      endpoint: 'openAI',
      context: 'image_generation',
    });
    expect(overriddenFile.llmDeliveryPath).toBe('none');
  });
});
