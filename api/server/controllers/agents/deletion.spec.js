const mongoose = require('mongoose');
const { v4: uuidv4 } = require('uuid');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createModels } = require('@librechat/data-schemas');
const { FileContext, FileSources, EToolResources } = require('librechat-data-provider');

jest.mock('~/config', () => ({
  getMCPServersRegistry: jest.fn(),
  getMCPManager: jest.fn(),
  getFlowStateManager: jest.fn(),
}));

jest.mock('~/server/services/Config', () => ({
  getCachedTools: jest.fn().mockResolvedValue({}),
  checkCapability: jest.fn(),
  getAppConfig: jest.fn(),
  getMCPServerTools: jest.fn(),
}));

describe('DELETE agent file cleanup', () => {
  let db;
  let mongoServer;
  let deleteAgent;
  const owner = new mongoose.Types.ObjectId();
  const collaborator = new mongoose.Types.ObjectId();

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    createModels(mongoose);
    db = require('~/models');
    ({ deleteAgent } = require('./v1'));
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  const upload = async (user = owner) => {
    const file_id = uuidv4();
    await db.createFile(
      {
        file_id,
        user,
        context: FileContext.agents,
        filename: 'notes.txt',
        filepath: `/uploads/${user}/${file_id}__notes.txt`,
        source: FileSources.local,
        type: 'text/plain',
        bytes: 5,
      },
      true,
    );
    return file_id;
  };

  const listing = (file_ids) => ({ [EToolResources.file_search]: { file_ids } });

  const deleteAgentListing = async (file_ids, earlier) => {
    const agent = await db.createAgent({
      id: `agent_${uuidv4()}`,
      name: 'Agent',
      provider: 'openai',
      model: 'gpt-4',
      author: owner,
      tool_resources: listing(file_ids),
    });
    if (earlier) {
      await mongoose.models.Agent.updateOne(
        { id: agent.id },
        { $push: { versions: { tool_resources: listing(earlier) } } },
      );
    }
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await deleteAgent({ params: { id: agent.id }, user: { id: owner.toString() } }, res);
    expect(res.json).toHaveBeenCalledWith({ message: 'Agent deleted' });
  };

  const isTrashed = async (file_id) => {
    const [file] = await db.getFiles({ file_id }, null, null, null, { includeTrashed: true });
    return file.trashedAt != null;
  };

  it('moves an unused file of the deleter to Trash, from where it can be restored', async () => {
    const file_id = await upload();

    await deleteAgentListing([file_id]);

    const trash = await db.listTrashedFiles({ userId: owner.toString() });
    expect(trash.files.map((file) => file.file_id)).toContain(file_id);
    const restored = await db.restoreFile(
      { userId: owner.toString(), fileId: file_id },
      new Date(),
    );
    expect(restored).toBe(true);
    expect(await isTrashed(file_id)).toBe(false);
  });

  it('moves a file that only an earlier version of the agent listed', async () => {
    const file_id = await upload();

    await deleteAgentListing([], [file_id]);

    expect(await isTrashed(file_id)).toBe(true);
  });

  it('leaves a file someone else uploaded to the agent', async () => {
    const theirs = await upload(collaborator);

    await deleteAgentListing([theirs]);

    expect(await isTrashed(theirs)).toBe(false);
  });

  it('leaves a file used in a chat', async () => {
    const file_id = await upload();
    await mongoose.models.Message.create({
      messageId: uuidv4(),
      conversationId: uuidv4(),
      user: owner.toString(),
      files: [{ file_id }],
    });

    await deleteAgentListing([file_id]);

    expect(await isTrashed(file_id)).toBe(false);
  });

  it('still deletes the agent when a file cannot be moved', async () => {
    const file_id = await upload();
    const move = jest.spyOn(db, 'trashFile').mockRejectedValueOnce(new Error('write failed'));

    await deleteAgentListing([file_id]);

    expect(move).toHaveBeenCalled();
    expect(await isTrashed(file_id)).toBe(false);
    move.mockRestore();
  });
});
