/**
 * Loads the real wiring against the real packages. Only the app's own singletons are stood
 * in for, so a factory the packages do not export fails here and not on a chat request.
 */
jest.mock('~/server/services/Config/app', () => ({ getAppConfig: jest.fn() }));

const { getAppConfig } = require('~/server/services/Config/app');

describe('subscribe tool wiring', () => {
  it('builds everything the tools need from what the packages really export', () => {
    const deps = require('./subscribe');
    for (const [name, methods] of Object.entries({
      people: ['see', 'linked', 'allowed'],
      watches: ['add', 'list', 'remove', 'hold', 'end'],
      connections: ['list'],
      subscriptions: ['adopt', 'get'],
      providers: ['refer', 'list'],
    })) {
      for (const method of methods) expect(deps[name][method]).toEqual(expect.any(Function));
    }
    expect(deps.usable).toEqual(expect.any(Function));
    expect(deps.changed).toEqual(expect.any(Function));
    expect(deps.getConvo).toEqual(expect.any(Function));
    for (const method of ['grant', 'view', 'confirm'])
      expect(deps.grants()[method]).toEqual(expect.any(Function));
    expect(deps.jobs.getJobStore).toEqual(expect.any(Function));
  });

  it('shows nobody anything while events are off', async () => {
    getAppConfig.mockResolvedValue({ endpoints: { agents: {} } });
    const { people } = require('./subscribe');
    await expect(people.allowed('owner', 'github:pr:1:1')).resolves.toEqual({
      ok: false,
      code: 'unset',
    });
    expect(getAppConfig).toHaveBeenCalledWith({ baseOnly: true });
  });
});
