import dns from 'node:dns';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import type { AddressInfo } from 'node:net';
import { MCPConnection } from '../connection';

jest.mock('@librechat/data-schemas', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

type LookupCallback = (error: Error | null, addresses?: dns.LookupAddress[]) => void;

describe('MCP WebSocket connections', () => {
  let server: WebSocketServer;
  let connection: MCPConnection | undefined;
  let port: number;
  const connected = jest.fn();

  beforeEach(async () => {
    connected.mockClear();
    server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    port = (server.address() as AddressInfo).port;
    server.on('connection', (socket, request) => {
      connected(request.headers.host);
      socket.on('message', (data) => {
        const { id, method } = JSON.parse(data.toString());
        if (id == null) return;
        const serverInfo = { name: 'loopback', version: '1.0.0' };
        const result =
          method === 'initialize'
            ? { protocolVersion: '2025-06-18', capabilities: {}, serverInfo }
            : {};
        socket.send(JSON.stringify({ jsonrpc: '2.0', id, result }));
      });
    });
  });

  afterEach(async () => {
    await connection?.disconnect().catch(() => undefined);
    connection = undefined;
    for (const client of server.clients) client.terminate();
    await new Promise((resolve) => server.close(resolve));
    jest.restoreAllMocks();
  });

  /** The first lookup answers the early check, the second one the connection. */
  function answer(checked: string | Error, used: string | Error) {
    const check = jest.spyOn(dns.promises, 'lookup') as unknown as jest.Mock;
    if (checked instanceof Error) check.mockRejectedValue(checked);
    else check.mockResolvedValue([{ address: checked, family: 4 }]);
    const use = jest.spyOn(dns, 'lookup') as unknown as jest.Mock;
    use.mockImplementation((_host: string, _options: object, callback: LookupCallback) => {
      if (used instanceof Error) process.nextTick(callback, used);
      else process.nextTick(callback, null, [{ address: used, family: 4 }]);
    });
  }

  function connect(allowedAddresses?: string[]) {
    connection = new MCPConnection({
      serverName: 'loopback',
      serverConfig: { type: 'websocket', url: `ws://mcp.example.com:${port}/` },
      useSSRFProtection: true,
      allowedAddresses,
    });
    return connection.connect();
  }

  it('connects by name to a host the operator allows', async () => {
    answer('127.0.0.1', '127.0.0.1');
    await connect([`mcp.example.com:${port}`]);
    expect(connected).toHaveBeenCalledWith(`mcp.example.com:${port}`);
    expect(await connection?.isConnected()).toBe(true);
  });

  it('checks the address the socket connects to', async () => {
    answer('8.8.8.8', '127.0.0.1');
    await expect(connect()).rejects.toThrow();
    expect(connected).not.toHaveBeenCalled();
  });

  it('refuses a host whose name cannot be checked', async () => {
    const failure = Object.assign(new Error('lookup failed'), { code: 'EAI_AGAIN' });
    answer(failure, failure);
    await expect(connect()).rejects.toThrow();
    answer(failure, '127.0.0.1');
    await expect(connect()).rejects.toThrow();
    expect(connected).not.toHaveBeenCalled();
  });
});
