jest.mock('~/models', () => ({ updateUser: jest.fn(), updateFile: jest.fn() }));
/* An ES module, which Jest does not load here. */
jest.mock(
  'file-type',
  () => ({ fileTypeFromBuffer: async () => ({ ext: 'jpg', mime: 'image/jpeg' }) }),
  { virtual: true },
);

const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const { getBufferMetadata } = require('~/server/utils/files');
const { uploadLocalImage } = require('../Local/images');
const { uploadLocalFile } = require('../Local/crud');

/** What a phone held upright writes: sideways pixels, and the note to turn them. */
const takePhoto = (width, height) =>
  sharp({ create: { width, height, channels: 3, background: '#357' } })
    .withMetadata({ orientation: 6 })
    .jpeg()
    .toBuffer();

describe('a phone photo taken upright', () => {
  let folder;
  let file;
  let req;

  beforeEach(async () => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'upright-photo-'));
    file = { path: path.join(folder, 'photo.jpg'), mimetype: 'image/jpeg' };
    fs.writeFileSync(file.path, await takePhoto(2016, 1512));
    req = {
      user: { id: 'user-1' },
      config: {
        imageOutputType: 'webp',
        paths: { imageOutput: path.join(folder, 'images'), uploads: path.join(folder, 'uploads') },
      },
    };
  });

  afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

  it('is stored as large as one taken sideways', async () => {
    const { filepath, width, height } = await uploadLocalImage({ req, file, file_id: 'file-1' });
    const stored = fs.readFileSync(
      path.join(folder, 'images', 'user-1', filepath.split('/').at(-1)),
    );

    expect({ width, height }).toEqual({ width: 768, height: 1024 });
    expect(await sharp(stored).metadata()).toMatchObject({ width: 768, height: 1024 });
  });

  it('is described with that size when it is kept as a file', async () => {
    const original = fs.readFileSync(file.path);
    const stored = await uploadLocalFile({ req, file, file_id: 'file-2' });

    expect(stored).toMatchObject({ width: 768, height: 1024, bytes: original.length });
  });

  it('is described as upright when it is saved from a URL', async () => {
    const { dimensions } = await getBufferMetadata(fs.readFileSync(file.path));

    expect(dimensions).toEqual({ width: 1512, height: 2016 });
  });
});
