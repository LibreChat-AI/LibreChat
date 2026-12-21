import { asTurn } from '~/agents/chat/turn.helper';
import { getBanIp } from './ban';

describe('getBanIp', () => {
  it.each(['127.0.0.1', '::1', '::ffff:127.0.0.1'])(
    'excludes the shared address %s only for verified trigger requests',
    (ip) => {
      const req = { ip, ...asTurn({ triggered: true }) };

      expect(getBanIp(req)).toBeUndefined();
      expect(req.ip).toBe(ip);
      expect(getBanIp({ ip, ...asTurn({ triggered: false }) })).toBe(ip);
      expect(getBanIp({ ip })).toBe(ip);
    },
  );

  it('does not trust internal transport headers without a verified identity', () => {
    const req = {
      ip: '127.0.0.1',
      headers: { 'x-lc-agent-trigger': '1', 'x-lc-response-worker': '1' },
    };

    expect(getBanIp(req)).toBe(req.ip);
  });

  it.each([
    ['an IPv4 address with a port', '203.0.113.7:48198', '203.0.113.7'],
    ['a plain IPv4 address', '203.0.113.7', '203.0.113.7'],
    ['a plain IPv6 address', '2001:db8::1:443', '2001:db8::1:443'],
    ['a full IPv6 address', '2001:db8:0:0:0:0:0:8080', '2001:db8:0:0:0:0:0:8080'],
    ['an IPv6 address in brackets with a port', '[2001:db8::1]:443', '2001:db8::1'],
    ['an IPv4 address mapped into IPv6', '::ffff:203.0.113.7', '::ffff:203.0.113.7'],
    ['a mapped address with a port', '::ffff:203.0.113.7:8080', '::ffff:203.0.113.7'],
  ])('gives %s without its port', (_label, ip, expected) => {
    const req = { ip };

    expect(getBanIp(req)).toBe(expected);
    expect(req.ip).toBe(ip);
  });

  it('preserves a missing IP address', () => {
    expect(getBanIp({ ip: undefined })).toBeUndefined();
  });
});
