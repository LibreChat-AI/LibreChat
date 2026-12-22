const express = require('express');
const request = require('supertest');
const { PermissionTypes, Permissions } = require('librechat-data-provider');

jest.mock('~/models', () => ({
  updateTagsForConversation: jest.fn(),
  updateConversationTag: jest.fn(),
  createConversationTag: jest.fn(),
  deleteConversationTag: jest.fn(),
  getConversationTags: jest.fn(),
  getRoleByName: jest.fn(),
}));

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = { id: 'user-1', role: 'USER' };
    next();
  },
}));

const { updateConversationTag, deleteConversationTag, getRoleByName } = require('~/models');
const router = require('../tags');

describe('Conversation tag routes', () => {
  const app = express();
  app.use(express.json());
  app.use('/api/tags', router);

  beforeEach(() => {
    getRoleByName.mockResolvedValue({
      permissions: { [PermissionTypes.BOOKMARKS]: { [Permissions.USE]: true } },
    });
  });

  it.each(['Q4 50% target', 'plan a%20b'])(
    'updates and deletes tag %j without double-decoding req.params.tag',
    async (tagName) => {
      const encoded = encodeURIComponent(tagName);
      const updated = { tag: 'Renamed', description: 'desc' };
      const deleted = { tag: tagName };
      updateConversationTag.mockResolvedValueOnce(updated);
      deleteConversationTag.mockResolvedValueOnce(deleted);

      const putRes = await request(app).put(`/api/tags/${encoded}`).send(updated);
      expect(putRes.status).toBe(200);
      expect(putRes.body).toEqual(updated);
      expect(updateConversationTag).toHaveBeenCalledWith('user-1', tagName, updated);

      const delRes = await request(app).delete(`/api/tags/${encoded}`);
      expect(delRes.status).toBe(200);
      expect(delRes.body).toEqual(deleted);
      expect(deleteConversationTag).toHaveBeenCalledWith('user-1', tagName);
    },
  );
});
