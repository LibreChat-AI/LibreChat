const os = require('os');
const path = require('path');
const fs = require('fs').promises;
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
  let root;
  const owner = new mongoose.Types.ObjectId();
  const collaborator = new mongoose.Types.ObjectId();

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    createModels(mongoose);
    db = require('~/models');
    ({ deleteAgent } = require('./v1'));
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-files-'));
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
    await fs.rm(root, { recursive: true, force: true });
  });

  const uploadFile = async ({ user = owner, context = FileContext.agents } = {}) => {
    const file_id = uuidv4();
    const stored = path.join(root, 'uploads', user.toString(), `${file_id}__notes.txt`);
    await fs.mkdir(path.dirname(stored), { recursive: true });
    await fs.writeFile(stored, 'notes');
    await db.createFile(
      {
        file_id,
        user,
        context,
        filename: 'notes.txt',
        filepath: `/uploads/${user}/${file_id}__notes.txt`,
        source: FileSources.local,
        type: 'text/plain',
        bytes: 5,
      },
      true,
    );
    return { file_id, stored };
  };

  const createAgent = (file_ids) =>
    db.createAgent({
      id: `agent_${uuidv4()}`,
      name: 'Agent',
      provider: 'openai',
      model: 'gpt-4',
      author: owner,
      tool_resources: { [EToolResources.file_search]: { file_ids } },
    });

  const remaining = async (file) => ({
    record: (await db.getFiles({ file_id: file.file_id })).length === 1,
    stored: await fs.access(file.stored).then(
      () => true,
      () => false,
    ),
  });

  it('destroys the files uploaded for the agent and keeps shared and chat files', async () => {
    const own = await uploadFile();
    const teammate = await uploadFile({ user: collaborator });
    const shared = await uploadFile();
    const attachment = await uploadFile({ context: FileContext.message_attachment });
    const agent = await createAgent(
      [own, teammate, shared, attachment].map((file) => file.file_id),
    );
    await createAgent([shared.file_id]);
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

    await deleteAgent(
      {
        params: { id: agent.id },
        user: { id: owner.toString() },
        config: { paths: { uploads: path.join(root, 'uploads'), publicPath: root } },
      },
      res,
    );

    expect(res.json).toHaveBeenCalledWith({ message: 'Agent deleted' });
    expect(await remaining(own)).toEqual({ record: false, stored: false });
    expect(await remaining(teammate)).toEqual({ record: false, stored: false });
    expect(await remaining(shared)).toEqual({ record: true, stored: true });
    expect(await remaining(attachment)).toEqual({ record: true, stored: true });
  });
});
