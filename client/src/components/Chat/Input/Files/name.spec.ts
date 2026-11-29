import { FileContext } from 'librechat-data-provider';
import { displayName } from './name';

const generated = { file_id: 'image-id', context: FileContext.image_generation, type: 'image/png' };

describe('file display names', () => {
  it.each([
    ['image-id-landscape.png', 'landscape.png'],
    ['other-id-photo.png', 'other-id-photo.png'],
    ['image-id-', 'image-id-'],
    ['', 'Unnamed file.png'],
  ])('shows %s as %s', (filename, name) => {
    expect(displayName({ ...generated, filename }, 'Unnamed file')).toBe(name);
  });

  it('prefers the saved original, including a genuine ID prefix', () => {
    const originalName = 'image-id-original.png';
    expect(displayName({ ...generated, originalName, filename: 'stored.png' }, 'Unnamed')).toBe(
      originalName,
    );
  });

  it('keeps the original name of an uploaded image', () => {
    const file = {
      ...generated,
      filename: 'image-id-landscape.png',
      context: FileContext.message_attachment,
    };
    expect(displayName(file, 'Unnamed file')).toBe(file.filename);
  });
});
