const net = require('net');
const http = require('http');
const request = require('supertest');

const describeOnMac = process.platform === 'darwin' ? describe : describe.skip;

describe('a test server on any free port', () => {
  describeOnMac('on macOS', () => {
    it('gets another port when the picked one is in use on 127.0.0.1', async () => {
      const createHandle = net._createServerHandle;
      const name = {};
      let other;
      const pick = jest.spyOn(net, '_createServerHandle').mockImplementationOnce((...args) => {
        const picked = createHandle(...args);
        picked.getsockname(name);
        other = createHandle('127.0.0.1', name.port, 4);
        return picked;
      });
      const server = http.createServer((_req, res) => res.end('own server')).listen(0);
      try {
        expect(other.getsockname({})).toBe(0);
        expect(server.address().port).not.toBe(name.port);
        await request(server).get('/').expect(200, 'own server');
      } finally {
        pick.mockRestore();
        other?.close();
        server.close();
      }
    });
  });

  it('has its port as soon as `listen` returns, on all addresses', () => {
    const server = http.createServer().listen(0);
    try {
      expect(server.address().port).toBeGreaterThan(0);
      expect(['::', '0.0.0.0']).toContain(server.address().address);
    } finally {
      server.close();
    }
  });
});
