/**
 * Loads the real wiring against the real packages. Only the app's own singletons are stood
 * in for, so a factory the packages do not export fails here and not when the server boots.
 */
jest.mock('~/server/services/Config/app', () => ({ getAppConfig: jest.fn() }));

describe('connection sharing wiring', () => {
  it('builds connection sharing from what the packages really export', () => {
    const sharing = require('./sharing');
    expect(sharing).toEqual({
      adopt: expect.any(Function),
      welcome: expect.any(Function),
      forget: expect.any(Function),
      migrate: expect.any(Function),
      usable: expect.any(Function),
      visible: expect.any(Function),
      describe: expect.any(Function),
    });
  });

  it('adopts nothing and allows nothing for a connection with no ACL id', async () => {
    const sharing = require('./sharing');
    await expect(sharing.adopt({ createdBy: 'x' })).resolves.toBeUndefined();
    await expect(sharing.usable({}, { id: 'u' })).resolves.toBe(false);
  });
});
