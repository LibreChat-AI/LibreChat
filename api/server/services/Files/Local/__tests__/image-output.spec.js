jest.mock('~/models', () => ({
  updateUser: jest.fn(),
  updateFile: jest.fn(async (doc) => doc),
  hasOtherImageReference: jest.fn().mockResolvedValue(false),
}));
/** `file-type` is ESM only and jest cannot load it, so the sniffed type is supplied. */
jest.mock('~/server/utils', () => ({
  getBufferMetadata: async (buffer) => ({
    bytes: buffer.length,
    type: 'image/png',
    dimensions: { width: 2, height: 2 },
    extension: 'png',
  }),
}));

const mockRoot = require('fs').mkdtempSync(
  require('path').join(require('os').tmpdir(), 'image-output-'),
);

jest.mock('~/config/paths', () => {
  const path = require('path');
  return {
    publicPath: path.join(mockRoot, 'public'),
    uploads: path.join(mockRoot, 'uploads'),
    imageOutput: path.join(mockRoot, 'served'),
  };
});

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const paths = require('~/config/paths');
const { saveLocalBuffer, saveFileFromURL, deleteLocalFile } = require('../crud');
const { prepareImagesLocal, processLocalAvatar } = require('../images');

describe('local images with imageOutput outside publicPath', () => {
  const userId = 'user-1';
  const req = { user: { id: userId }, config: { paths } };
  let png;

  beforeAll(async () => {
    png = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#000' } })
      .png()
      .toBuffer();
  });

  beforeEach(() => {
    fs.rmSync(mockRoot, { recursive: true, force: true });
    fs.mkdirSync(mockRoot, { recursive: true });
  });

  afterAll(() => fs.rmSync(mockRoot, { recursive: true, force: true }));

  const unservedImages = () => path.join(paths.publicPath, 'images');
  const servedImage = (name) => {
    const file = path.join(paths.imageOutput, userId, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, png);
    return file;
  };

  it('saveLocalBuffer writes an image where /images is served from', async () => {
    const url = await saveLocalBuffer({ userId, buffer: png, fileName: 'a.png' });

    expect(url).toBe('/images/user-1/a.png');
    expect(fs.existsSync(path.join(paths.imageOutput, userId, 'a.png'))).toBe(true);
    expect(fs.existsSync(unservedImages())).toBe(false);
  });

  it('saveFileFromURL writes an image where /images is served from', async () => {
    const result = await saveFileFromURL(
      { userId, URL: 'https://example.com/c', fileName: 'c.png' },
      async () => png,
    );

    expect(result.filepath).toBe('/images/user-1/c.png');
    expect(fs.existsSync(path.join(paths.imageOutput, userId, 'c.png'))).toBe(true);
    expect(fs.existsSync(unservedImages())).toBe(false);
  });

  it('prepareImagesLocal reads an image from where /images is served from', async () => {
    servedImage('d.png');

    const [, encoded] = await prepareImagesLocal(req, {
      file_id: 'file-d',
      filepath: '/images/user-1/d.png',
    });

    expect(encoded).toBe(png.toString('base64'));
  });

  it('prepareImagesLocal still reads an image saved under publicPath before the fix', async () => {
    const legacy = path.join(unservedImages(), userId, 'old.png');
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, png);

    const [, encoded] = await prepareImagesLocal(req, {
      file_id: 'file-old',
      filepath: '/images/user-1/old.png',
    });

    expect(encoded).toBe(png.toString('base64'));
  });

  it('prepareImagesLocal prefers the served image over a stale copy under publicPath', async () => {
    servedImage('both.png');
    const stale = path.join(unservedImages(), userId, 'both.png');
    fs.mkdirSync(path.dirname(stale), { recursive: true });
    fs.writeFileSync(stale, 'stale');

    const [, encoded] = await prepareImagesLocal(req, {
      file_id: 'file-both',
      filepath: '/images/user-1/both.png',
    });

    expect(encoded).toBe(png.toString('base64'));
  });

  it('deleteLocalFile removes an image from where /images is served from', async () => {
    const stored = servedImage('e.png');

    await deleteLocalFile(req, { file_id: 'file-e', filepath: '/images/user-1/e.png' });

    expect(fs.existsSync(stored)).toBe(false);
  });

  it('processLocalAvatar stores the avatar where /images is served from', async () => {
    const url = await processLocalAvatar({ buffer: png, userId, manual: 'false' });

    const route = url.split('?')[0];
    expect(route.startsWith('/images/user-1/')).toBe(true);
    const stored = path.join(paths.imageOutput, route.slice('/images/'.length));
    expect(fs.readFileSync(stored).equals(png)).toBe(true);
  });
});
