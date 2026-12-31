const mockDeleteFile = jest.fn();
const mockProcessAvatar = jest.fn();

jest.mock('~/server/services/Files/strategies', () => ({
  getStrategyFunctions: () => ({ processAvatar: mockProcessAvatar, deleteFile: mockDeleteFile }),
}));
jest.mock('~/server/services/Files/images/avatar', () => ({
  resizeAvatar: jest.fn().mockResolvedValue(Buffer.from('image')),
}));
jest.mock('~/server/utils/getFileStrategy', () => ({ getFileStrategy: () => 'local' }));
jest.mock('~/server/services/Files/process', () => ({ filterFile: jest.fn() }));

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { randomUUID } = require('crypto');
const { PictureServiceError } = require('@librechat/api');
const { resizeAvatar } = require('~/server/services/Files/images/avatar');
const router = require('./avatar');

/** The route removes the staged file after it has answered, so each upload needs its own. */
const upload = async () => {
  const staged = path.join(os.tmpdir(), `avatar-upload-${randomUUID()}.png`);
  fs.writeFileSync(staged, 'image');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: 'user-1', avatar: '/images/user-1/avatar-1.png?manual=true' };
    req.config = {};
    req.file = { path: staged };
    next();
  });
  app.use('/', router);
  return request(app).post('/').send({ manual: 'true' });
};

describe('avatar upload', () => {
  beforeEach(() => jest.clearAllMocks());

  it('deletes the previous avatar after the new one is saved', async () => {
    mockProcessAvatar.mockResolvedValue('/images/user-1/avatar-2.png?manual=true');
    const response = await upload();

    expect(response.status).toBe(200);
    expect(mockDeleteFile).toHaveBeenCalledWith(
      expect.objectContaining({ user: expect.objectContaining({ id: 'user-1' }) }),
      expect.objectContaining({ filepath: '/images/user-1/avatar-1.png' }),
    );
  });

  it('keeps the previous avatar when the new one is not stored', async () => {
    mockProcessAvatar.mockRejectedValue(new Error('unavailable'));
    const response = await upload();

    expect(response.status).toBe(500);
    expect(mockDeleteFile).not.toHaveBeenCalled();
  });

  it('asks to try again when no picture can be processed right now', async () => {
    resizeAvatar.mockRejectedValueOnce(new PictureServiceError('UNAVAILABLE'));
    const response = await upload();

    expect(response.status).toBe(503);
    expect(response.body).toEqual({ message: 'com_error_files_pictures_unavailable' });
    expect(mockProcessAvatar).not.toHaveBeenCalled();
    expect(mockDeleteFile).not.toHaveBeenCalled();
  });
});
