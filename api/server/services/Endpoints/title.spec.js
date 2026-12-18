const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const mockTitles = new Map();
jest.mock('~/cache/getLogStores', () => () => ({
  get: async (key) => mockTitles.get(key),
  set: async (key, value) => mockTitles.set(key, value),
  delete: async (key) => mockTitles.delete(key),
}));

const { Conversation, Message } = require('~/db/models');
const addAgentTitle = require('./agents/title');

describe('generated title reply provenance', () => {
  let mongo;
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongo?.stop();
  });
  beforeEach(async () => {
    await Conversation.deleteMany({});
    mockTitles.clear();
  });

  it('preserves reply activity through an automatic agent title without loading history', async () => {
    const conversationId = 'automatic-title';
    const replyAt = new Date('2026-08-16T10:00:00.000Z');
    await Conversation.create({
      conversationId,
      user: 'title-user',
      endpoint: 'agents',
      title: 'New Chat',
      createdAt: replyAt,
      updatedAt: replyAt,
      lastResponseAt: replyAt,
    });
    const req = { user: { id: 'title-user' }, body: {}, config: {} };
    const history = jest.spyOn(Message, 'find');
    try {
      await addAgentTitle(req, {
        text: 'Automatic title',
        conversationId,
        client: {
          options: { titleConvo: true },
          titleConvo: async () => 'Automatic title',
        },
      });
      expect(history).not.toHaveBeenCalled();
      const saved = await Conversation.findOne({ conversationId }).lean();
      expect(saved.title).toBe('Automatic title');
      expect(saved.lastResponseAt).toEqual(replyAt);
      expect(saved.updatedAt).toEqual(replyAt);
    } finally {
      history.mockRestore();
    }
  });
});
