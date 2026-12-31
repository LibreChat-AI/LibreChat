jest.mock('@librechat/data-schemas', () => ({ logger: { error: jest.fn() } }));
jest.mock('@librechat/api', () => ({
  avatarFileName: jest.requireActual('@librechat/api').avatarFileName,
  sniffImageMimeType: jest.requireActual('@librechat/api').sniffImageMimeType,
  stripAzureAvatarURL: jest.requireActual('@librechat/api').stripAzureAvatarURL,
}));
jest.mock('~/models', () => ({ updateUser: jest.fn(), updateFile: jest.fn() }));
jest.mock('./crud', () => ({ saveBufferToAzure: jest.fn() }));

const { updateUser } = require('~/models');
const { saveBufferToAzure } = require('./crud');
const { processAzureAvatar } = require('./images');

it('preserves the manual avatar flag on a bare address', async () => {
  saveBufferToAzure.mockResolvedValue(
    'https://account.blob.core.windows.net/files/images/owner/avatar.png?sv=2020-08-04&sig=placeholder',
  );
  const buffer = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lWQAAAAASUVORK5CYII=',
    'base64',
  );
  const url = await processAzureAvatar({ buffer, userId: 'owner', manual: 'true' });
  expect(url).toMatch(
    /^https:\/\/account\.blob\.core\.windows\.net\/files\/images\/owner\/avatar\.png\?manual=true$/,
  );
  expect(updateUser).toHaveBeenCalledWith('owner', { avatar: url });
});
