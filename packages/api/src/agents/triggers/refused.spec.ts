import { lostAccess } from './refused';

describe('lostAccess', () => {
  it.each([
    ['FIRE_REJECTED', 403, true],
    ['FIRE_REJECTED', 404, true],
    ['CONTINUE_REJECTED', 403, true],
    ['FIRE_REJECTED', 503, false],
    ['FIRE_REJECTED', undefined, false],
    /** A refusal that says itself what is wrong is told as that. */
    ['MCP_AUTH_REQUIRED', 403, false],
  ])('reads %s with %s as %s', (code, status, lost) => {
    expect(lostAccess({ code, status })).toBe(lost);
  });
});
