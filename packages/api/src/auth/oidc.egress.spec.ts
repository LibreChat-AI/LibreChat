import dns from 'node:dns';
import jwt from 'jsonwebtoken';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import type { Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { OidcAccessTokenOptions } from './oidc';
import { clearOidcAccessTokenCache, createOidcDownloader, verifyOidcAccessToken } from './oidc';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const keys = [{ ...publicKey.export({ format: 'jwk' }), alg: 'RS256', kid: 'key', use: 'sig' }];
const audience = 'agents';
const downloader = createOidcDownloader();

type LookupCallback = (error: Error | null, addresses: dns.LookupAddress[]) => void;
type Host = { origin: string; paths: string[]; server: Server };
type Handler = (path: string, res: ServerResponse) => void;

async function listen(handler: Handler): Promise<Host> {
  const paths: string[] = [];
  const server = createServer((req, res) => {
    paths.push(req.url ?? '');
    handler(req.url ?? '', res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, paths, server };
}

const sendJson = (res: ServerResponse, body: object) =>
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));

describe('OIDC destinations', () => {
  let issuer: Host;
  let other: Host;
  let discovery: Handler;

  beforeEach(async () => {
    jest.replaceProperty(process, 'env', { ...process.env });
    for (const name of ['proxy', 'http_proxy', 'https_proxy', 'no_proxy', 'openid_jwks_url']) {
      delete process.env[name];
      delete process.env[name.toUpperCase()];
    }
    clearOidcAccessTokenCache();
    other = await listen((path, res) =>
      sendJson(res, path === '/jwks' ? { keys } : { jwks_uri: `${other.origin}/jwks` }),
    );
    discovery = (_path, res) => sendJson(res, { jwks_uri: `${issuer.origin}/jwks` });
    issuer = await listen((path, res) =>
      path === '/jwks' ? sendJson(res, { keys }) : discovery(path, res),
    );
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const { server } of [issuer, other]) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  function verify(options: Partial<OidcAccessTokenOptions> = {}, jwksUri?: string) {
    const token = jwt.sign({ sub: 'client' }, privateKey, {
      audience,
      keyid: 'key',
      expiresIn: 300,
      algorithm: 'RS256',
      issuer: issuer.origin,
    });
    return verifyOidcAccessToken(
      token,
      { issuer: issuer.origin, audience, jwksUri },
      { downloader, ...options },
    );
  }

  it('reaches a private issuer that librechat.yaml names', async () => {
    const operator = { issuer: `${issuer.origin}/` };
    await expect(verify({ operator })).resolves.toMatchObject({ sub: 'client' });
    expect(issuer.paths).toEqual(['/.well-known/openid-configuration', '/jwks']);
  });

  it('reaches a private key set on another host when that issuer publishes it', async () => {
    discovery = (_path, res) => sendJson(res, { jwks_uri: `${other.origin}/jwks` });
    const operator = { issuer: issuer.origin };
    await expect(verify({ operator })).resolves.toMatchObject({ sub: 'client' });
    expect(other.paths).toEqual(['/jwks']);
  });

  it('refuses a private issuer that librechat.yaml does not name', async () => {
    await expect(verify()).rejects.toThrow();
    await expect(verify({ operator: { issuer: other.origin } })).rejects.toThrow();
    expect(issuer.paths).toEqual([]);
  });

  it('does not reuse what a named issuer resolved for one that is not named', async () => {
    await verify({ operator: { issuer: issuer.origin } });
    const requests = issuer.paths.length;
    await expect(verify()).rejects.toThrow();
    expect(issuer.paths).toHaveLength(requests);
  });

  it('reaches a private key set only when librechat.yaml or the environment sets it', async () => {
    const jwksUri = `${issuer.origin}/jwks`;
    await expect(verify({ operator: { issuer: issuer.origin } }, jwksUri)).rejects.toThrow();
    expect(issuer.paths).toEqual([]);
    await expect(verify({ operator: { jwksUri } }, jwksUri)).resolves.toMatchObject({
      sub: 'client',
    });
    process.env.OPENID_JWKS_URL = `${other.origin}/jwks`;
    await expect(verify({ useOpenIdJwksEnv: true })).resolves.toMatchObject({ sub: 'client' });
  });

  it('follows a redirect within the named issuer', async () => {
    discovery = (path, res) =>
      path === '/moved'
        ? sendJson(res, { jwks_uri: `${issuer.origin}/jwks` })
        : res.writeHead(302, { location: '/moved' }).end();
    const operator = { issuer: issuer.origin };
    await expect(verify({ operator })).resolves.toMatchObject({ sub: 'client' });
  });

  it('refuses a redirect from the named issuer to another private host', async () => {
    discovery = (_path, res) => res.writeHead(302, { location: `${other.origin}/moved` }).end();
    await expect(verify({ operator: { issuer: issuer.origin } })).rejects.toThrow();
    expect(other.paths).toEqual([]);
  });

  it('refuses a name that resolves to a private address for the connection', async () => {
    const { port } = new URL(issuer.origin);
    const lookup = jest.spyOn(dns, 'lookup') as unknown as jest.Mock;
    lookup.mockImplementation((_host: string, _options: object, callback: LookupCallback) =>
      process.nextTick(callback, null, [{ address: '127.0.0.1', family: 4 }]),
    );
    const connected = jest.fn();
    issuer.server.on('connection', connected);
    const token = jwt.sign({ sub: 'client' }, privateKey, { algorithm: 'RS256', keyid: 'key' });
    const config = { issuer: `https://idp.example.com:${port}`, audience };
    await expect(verifyOidcAccessToken(token, config, { downloader })).rejects.toThrow();
    const jwksUri = `https://idp.example.com:${port}/jwks`;
    await expect(
      verifyOidcAccessToken(token, { ...config, jwksUri }, { downloader }),
    ).rejects.toThrow();
    expect(lookup).toHaveBeenCalled();
    expect(connected).not.toHaveBeenCalled();
  });

  it('lets the proxy resolve only an issuer that librechat.yaml names', async () => {
    const targets: string[] = [];
    issuer.server.on('connect', (request, socket) => {
      targets.push(request.url ?? '');
      socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
    });
    process.env.PROXY = issuer.origin;
    const token = jwt.sign({ sub: 'client' }, privateKey, { algorithm: 'RS256', keyid: 'key' });
    const config = { issuer: 'https://idp.invalid', audience };
    await expect(verifyOidcAccessToken(token, config, { downloader })).rejects.toThrow();
    expect(targets).toEqual([]);
    await expect(
      verifyOidcAccessToken(token, config, { downloader, operator: config }),
    ).rejects.toThrow();
    expect(targets).toEqual(['idp.invalid:443']);
  });
});
