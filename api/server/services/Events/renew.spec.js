/**
 * Loads the real wiring against the real packages. Only the app's own singletons are stood
 * in for, so a factory the packages do not export fails here and not when the server boots.
 */
jest.mock('~/server/services/Config/app', () => ({ getAppConfig: jest.fn() }));

describe('token renewal wiring', () => {
  it('builds the renewal job from what the packages really export', () => {
    const renewer = require('./renew');
    expect(renewer).toEqual({
      pass: expect.any(Function),
      initialize: expect.any(Function),
      stop: expect.any(Function),
      wake: expect.any(Function),
    });
  });

  it('stops cleanly when it was never started', async () => {
    const renewer = require('./renew');
    await expect(renewer.stop()).resolves.toBeUndefined();
  });
});
