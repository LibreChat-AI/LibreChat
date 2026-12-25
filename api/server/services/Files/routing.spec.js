/**
 * Loads the real wiring against the real packages, so a name re-exported from a package that
 * does not export it surfaces here as `undefined` instead of on an upload request.
 */
describe('upload routing wiring', () => {
  it('exports only functions the packages really provide', () => {
    const routing = require('./routing');
    const names = Object.keys(routing);
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      expect([name, typeof routing[name]]).toEqual([name, 'function']);
    }
  });
});
