import express from 'express';
import request from 'supertest';
import type { Request } from 'express';
import { removePorts, warnSessionProxy, configureProxyTrust, parseTrustedProxyHops } from './ports';

const req = (ip: string | undefined): Request => ({ ip }) as Request;

describe('removePorts', () => {
  describe('bare IPv4 (no port)', () => {
    test('returns a standard private IP unchanged', () => {
      expect(removePorts(req('192.168.1.1'))).toBe('192.168.1.1');
    });

    test('returns a public IP unchanged', () => {
      expect(removePorts(req('149.154.20.46'))).toBe('149.154.20.46');
    });

    test('returns loopback unchanged', () => {
      expect(removePorts(req('127.0.0.1'))).toBe('127.0.0.1');
    });
  });

  describe('IPv4 with port (the primary bug scenario)', () => {
    test('strips port from a private IP', () => {
      expect(removePorts(req('192.168.1.1:8080'))).toBe('192.168.1.1');
    });

    test('strips port from the IP in the original issue report', () => {
      expect(removePorts(req('149.154.20.46:48198'))).toBe('149.154.20.46');
    });

    test('strips a low port number', () => {
      expect(removePorts(req('10.0.0.1:80'))).toBe('10.0.0.1');
    });

    test('strips a high port number', () => {
      expect(removePorts(req('10.0.0.1:65535'))).toBe('10.0.0.1');
    });
  });

  describe('bare IPv6 (no port)', () => {
    test('returns loopback unchanged', () => {
      expect(removePorts(req('::1'))).toBe('::1');
    });

    test('returns a full address unchanged', () => {
      expect(removePorts(req('2001:db8::1'))).toBe('2001:db8::1');
    });

    test('returns an IPv4-mapped IPv6 address unchanged', () => {
      expect(removePorts(req('::ffff:192.168.1.1'))).toBe('::ffff:192.168.1.1');
    });

    test('returns a fully expanded IPv6 unchanged', () => {
      expect(removePorts(req('2001:0db8:85a3:0000:0000:8a2e:0370:7334'))).toBe(
        '2001:0db8:85a3:0000:0000:8a2e:0370:7334',
      );
    });
  });

  describe('bracketed IPv6 with port', () => {
    test('extracts loopback from brackets with port', () => {
      expect(removePorts(req('[::1]:8080'))).toBe('::1');
    });

    test('extracts a full address from brackets with port', () => {
      expect(removePorts(req('[2001:db8::1]:443'))).toBe('2001:db8::1');
    });

    test('extracts address from brackets without port', () => {
      expect(removePorts(req('[::1]'))).toBe('::1');
    });
  });

  describe('falsy / missing ip', () => {
    test('returns undefined when ip is undefined', () => {
      expect(removePorts(req(undefined))).toBeUndefined();
    });

    test('returns empty string when ip is empty string', () => {
      expect(removePorts({ ip: '' } as Request)).toBe('');
    });

    test('returns undefined when req is null', () => {
      expect(removePorts(null as unknown as Request)).toBeUndefined();
    });
  });

  describe('IPv4-mapped IPv6 with port', () => {
    test('strips port from an IPv4-mapped IPv6 address', () => {
      expect(removePorts(req('::ffff:1.2.3.4:8080'))).toBe('::ffff:1.2.3.4');
    });
  });

  describe('express-rate-limit v8 heuristic guard', () => {
    test('function source does not contain "req.ip" (guards against ERR_ERL_KEY_GEN_IPV6)', () => {
      expect(removePorts.toString()).not.toContain('req.ip');
    });
  });

  describe('unrecognized formats fall through unchanged', () => {
    test('returns garbage input unchanged', () => {
      expect(removePorts(req('not-an-ip'))).toBe('not-an-ip');
    });
  });
});

describe('parseTrustedProxyHops', () => {
  test.each([undefined, '', '0', '-1', '0.5', 'Infinity', 'true', '1e2', '0x1', 'not-a-number'])(
    'ignores client forwarding headers when configured as %p',
    async (value) => {
      const app = express();
      app.set('trust proxy', parseTrustedProxyHops(value));
      app.get('/', (req, res) => {
        res.json({ ip: req.ip, peer: req.socket.remoteAddress, secure: req.secure });
      });
      const result = await request(app)
        .get('/')
        .set('X-Forwarded-For', '203.0.113.10')
        .set('X-Forwarded-Proto', 'https')
        .expect(200);
      expect(result.body.ip).toBe(result.body.peer);
      expect(result.body.secure).toBe(false);
    },
  );

  it('honors an explicitly configured single trusted hop', async () => {
    const app = express();
    app.set('trust proxy', parseTrustedProxyHops('1'));
    app.get('/', (req, res) => {
      res.json({ ip: req.ip });
    });
    const result = await request(app)
      .get('/')
      .set('X-Forwarded-For', '198.51.100.10, 203.0.113.10')
      .expect(200);
    expect(result.body.ip).toBe('203.0.113.10');
  });
});

describe('warnSessionProxy', () => {
  const logger = { warn: jest.fn() };

  beforeEach(() => logger.warn.mockClear());

  test.each([undefined, '', '0', 'true'])(
    'warns when cookies are Secure and TRUST_PROXY is %p',
    (value) => {
      warnSessionProxy({ secure: true, trustProxy: value, logger });

      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('TRUST_PROXY'));
    },
  );

  it('stays silent when a proxy hop is trusted', () => {
    warnSessionProxy({ secure: true, trustProxy: '1', logger });

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('stays silent when cookies are not Secure', () => {
    warnSessionProxy({ secure: false, trustProxy: undefined, logger });

    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe('configureProxyTrust', () => {
  const logger = { info: jest.fn(), warn: jest.fn() };

  const start = (trustProxy: string | undefined) => {
    const app = express();
    configureProxyTrust(app, { trustProxy, logger });
    app.get('/', (req, res) => {
      res.json({ ip: req.ip });
    });
    return app;
  };

  beforeEach(() => {
    logger.info.mockClear();
    logger.warn.mockClear();
  });

  describe('at startup', () => {
    test.each([undefined, '', '  '])('warns once when TRUST_PROXY is %p', (value) => {
      start(value);

      expect(logger.info).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('TRUST_PROXY is not set'));
    });

    test.each(['true', '-1', '0.5', 'loopback', '99999999999999999999'])(
      'warns without repeating the value when TRUST_PROXY is %p',
      (value) => {
        start(value);

        expect(logger.info).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('not a valid number of proxies'),
        );
        expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining(value));
      },
    );

    test.each([
      ['0', 'Trusted proxies: 0'],
      [' 0 ', 'Trusted proxies: 0'],
      ['2', 'Trusted proxies: 2'],
    ])('reports a chosen value of %p on one plain line', (value, line) => {
      start(value);

      expect(logger.warn).not.toHaveBeenCalled();
      expect(logger.info).toHaveBeenCalledTimes(1);
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining(line));
    });
  });

  describe('on requests', () => {
    it('warns once, without the header or host, while no proxy is trusted', async () => {
      const app = start('0');

      await request(app).get('/').expect(200);
      expect(logger.warn).not.toHaveBeenCalled();

      for (const ip of ['203.0.113.10', '203.0.113.11']) {
        const result = await request(app)
          .get('/')
          .set('Host', 'chat.example.com')
          .set('X-Forwarded-For', ip)
          .expect(200);
        expect(result.body.ip).not.toBe(ip);
      }

      expect(logger.warn).toHaveBeenCalledTimes(1);
      const [message] = logger.warn.mock.calls[0];
      expect(message).toContain('X-Forwarded-For');
      expect(message).not.toContain('203.0.113');
      expect(message).not.toContain('chat.example.com');
    });

    it('stays silent when a proxy is trusted', async () => {
      const result = await request(start('1'))
        .get('/')
        .set('X-Forwarded-For', '203.0.113.10')
        .expect(200);

      expect(result.body.ip).toBe('203.0.113.10');
      expect(logger.warn).not.toHaveBeenCalled();
    });
  });
});
