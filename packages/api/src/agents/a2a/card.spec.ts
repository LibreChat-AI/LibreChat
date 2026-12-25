import { TaskState } from '@a2a-js/sdk';
import { createServer } from 'node:http';
import { ErrorTypes, a2aRuntimeSchema } from 'librechat-data-provider';
import type { AddressInfo } from 'node:net';
import type { A2AServer } from './server.helper';
import { startA2AServer } from './server.helper';
import { connectA2AAgent } from './card';
import { createA2AFetch } from './fetch';
import { A2ARunError } from './errors';

const servers: A2AServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function serve(): Promise<A2AServer> {
  const server = await startA2AServer((script) => script.status(TaskState.TASK_STATE_COMPLETED));
  servers.push(server);
  return server;
}

/** An agent whose runtime exempts both servers, and names only the first one's origin. */
async function connect(options: object = {}) {
  const own = await serve();
  const other = await serve();
  const connectTo = (extra: object = {}) =>
    connectA2AAgent(
      a2aRuntimeSchema.parse({
        card: own.card,
        auth: { type: 'bearer', secret: 'token-1' },
        allowedAddresses: [own.address, other.address],
        ...options,
        ...extra,
      }),
      { createFetch: createA2AFetch, log: () => undefined },
    );
  return { own, other, connectTo };
}

const file = ({ origin }: A2AServer) => new URL(`${origin}/files/a.csv`);
const last = ({ requests }: A2AServer) => requests[requests.length - 1];

describe('where a returned file is fetched from', () => {
  it('reaches an exempted address on the origin of the card, without our credentials', async () => {
    const { own, connectTo } = await connect();
    const { download } = await connectTo();
    expect(await (await download(file(own))).text()).toBe('file a.csv');
    expect(last(own)).toMatchObject({ path: '/files/a.csv' });
    expect(last(own).headers.authorization).toBeUndefined();
  });

  it('reaches an exempted address on an origin the operator allowed', async () => {
    const { other, connectTo } = await connect();
    const { download } = await connectTo({ allowedOrigins: [other.origin] });
    expect(await (await download(file(other))).text()).toBe('file a.csv');
    expect(last(other).headers.authorization).toBeUndefined();
  });

  it.each([{}, { allowInsecureHttp: true }])(
    'refuses an exempted address on any other origin (%j)',
    async (options) => {
      const { other, connectTo } = await connect(options);
      const { download } = await connectTo();
      await expect(download(file(other))).rejects.toThrow('A2A request blocked: address');
      const name = new URL(file(other).href.replace('127.0.0.1', 'localhost'));
      await expect(download(name)).rejects.toThrow('A2A request blocked: address');
      expect(other.requests).toEqual([]);
    },
  );

  it('follows no redirect', async () => {
    const { own, other, connectTo } = await connect();
    const { download } = await connectTo();
    const moved = new URL(`${own.origin}/moved?to=${encodeURIComponent(file(other).href)}`);
    await expect(download(moved)).rejects.toThrow();
    expect(last(own)).toMatchObject({ path: '/moved' });
    expect(other.requests).toEqual([]);
  });

  it('lets a public address through over HTTPS only', async () => {
    const { connectTo } = await connect();
    const { download } = await connectTo();
    /** Aborted before it leaves, so a request that is let through reaches nobody. */
    const signal = AbortSignal.abort();
    const send = (url: string) => download(new URL(url), { signal });
    await expect(send('https://files.example/a.csv')).rejects.toMatchObject({ name: 'AbortError' });
    await expect(send('http://files.example/a.csv')).rejects.toThrow('plaintext');
  });
});

it('reads the trusted keys from an exempted address of any origin', async () => {
  const { other, connectTo } = await connect();
  /** The card is not signed, so it is refused, but only after the keys were read. */
  await expect(connectTo({ trustedKeys: `${other.origin}/files/keys.json` })).rejects.toMatchObject(
    {
      code: 'sdk_runtime_invalid',
    },
  );
  expect(last(other)).toMatchObject({ path: '/files/keys.json' });
});

it.each([
  ['null', () => 'null'],
  ['non-array extensions', () => JSON.stringify({ capabilities: { extensions: 'bad' } })],
  ['non-array interfaces', () => JSON.stringify({ supportedInterfaces: 'bad' })],
  [
    'non-string protocolBinding',
    (origin: string) =>
      JSON.stringify({
        supportedInterfaces: [
          { url: `${origin}/rpc`, protocolVersion: '1.0', protocolBinding: 123 },
        ],
      }),
  ],
  [
    'non-array defaultInputModes',
    (origin: string) =>
      JSON.stringify({
        defaultInputModes: 'text/plain',
        supportedInterfaces: [
          { url: `${origin}/rpc`, protocolVersion: '1.0', protocolBinding: 'JSONRPC' },
        ],
      }),
  ],
])(
  'reports a malformed card (%s) as unavailable instead of throwing a raw error',
  async (_name, body) => {
    const server = createServer((_req, res) => {
      const { port } = server.address() as AddressInfo;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(body(`http://127.0.0.1:${port}`));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const address = `127.0.0.1:${port}`;
    try {
      const attempt = connectA2AAgent(
        a2aRuntimeSchema.parse({
          card: `http://${address}/.well-known/agent-card.json`,
          allowedAddresses: [address],
        }),
        { createFetch: createA2AFetch, log: () => undefined },
      );
      await expect(attempt).rejects.toBeInstanceOf(A2ARunError);
      await expect(attempt).rejects.toMatchObject({ code: ErrorTypes.A2A_UNAVAILABLE });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);
