const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

jest.mock('../connect', () => jest.fn(async () => undefined));
jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn(async () => ({ balance: { enabled: true } })),
}));

describe('add-balance script', () => {
  const originalArgv = process.argv;
  const originalLog = console.log;
  let server;

  beforeAll(async () => {
    server = await MongoMemoryServer.create();
    await mongoose.connect(server.getUri());
  });

  afterAll(async () => {
    process.argv = originalArgv;
    console.log = originalLog;
    await mongoose.disconnect();
    await server.stop();
  });

  it('reports success when the adjustment brings the balance to zero', async () => {
    const { User, Balance } = require('@librechat/data-schemas').createModels(mongoose);
    const user = await User.create({ email: 'owed@example.com', provider: 'local' });
    await Balance.create({ user: user._id, tokenCredits: -100 });
    process.argv = ['node', 'add-balance.js', 'owed@example.com', '100'];
    console.log = jest.fn();

    /** The script runs on load and ends in process.exit, so the exit code is its result. */
    const code = await new Promise((resolve) => {
      jest.spyOn(process, 'exit').mockImplementation((status) => {
        resolve(status);
        return new Promise(() => undefined);
      });
      require('../add-balance');
    });

    expect((await Balance.findOne({ user: user._id }).lean()).tokenCredits).toBe(0);
    expect(code).toBe(0);
  });
});
