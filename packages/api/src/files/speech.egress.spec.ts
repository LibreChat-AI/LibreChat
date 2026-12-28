import axios from 'axios';
import dns from 'node:dns';
import { fetch } from 'undici';
import { once } from 'node:events';
import { connect } from 'node:net';
import { createServer } from 'node:http';
import type { AppConfig } from '@librechat/data-schemas';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { applySpeechTransport, getSpeechTransport } from './speech';
import { createSSRFSafeFetchOptions } from '~/auth/agent';
import { guardStoredRequest } from '~/endpoints/address';

type LookupCallback = (error: Error | null, addresses: dns.LookupAddress[]) => void;

const listen = async (server: Server) => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
};

describe('checked transports with a real proxy and provider', () => {
  const hits: string[] = [];
  const tunnels: string[] = [];
  const forwarded: string[] = [];
  let provider: Server;
  let proxy: Server;
  let port: number;

  beforeAll(async () => {
    provider = createServer((req, res) => {
      hits.push(req.url ?? '');
      if (req.url === '/moved') res.writeHead(302, { location: '/speech' });
      res.end('audio');
    });
    port = await listen(provider);
    proxy = createServer((req, res) => {
      forwarded.push(req.url ?? '');
      res.end('forwarded');
    });
    proxy.on('connect', (req, client) => {
      tunnels.push(req.url ?? '');
      const upstream = connect(port, '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        client.pipe(upstream).pipe(client);
      });
      client.on('error', () => upstream.destroy());
      upstream.on('error', () => client.destroy());
    });
    await listen(proxy);
  });

  beforeEach(() => {
    hits.length = tunnels.length = forwarded.length = 0;
    jest.replaceProperty(process, 'env', { ...process.env });
    for (const name of ['proxy', 'http_proxy', 'https_proxy', 'no_proxy']) {
      delete process.env[name];
      delete process.env[name.toUpperCase()];
    }
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    for (const server of [provider, proxy]) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  function useProxy() {
    process.env.PROXY = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  }

  /** Only `speech.example.com` is answered here, so the proxy's own host keeps resolving. */
  function resolveTo(address: string) {
    const lookup = jest.spyOn(dns, 'lookup') as unknown as jest.Mock;
    lookup.mockImplementation((_host: string, _options: object, callback: LookupCallback) =>
      process.nextTick(callback, null, [{ address, family: 4 }]),
    );
  }

  const url = () => `http://speech.example.com:${port}/speech`;
  const stored = (): Pick<AppConfig, 'config' | 'speech'> =>
    ({ config: {}, speech: { stt: { openai: { url: url() } } } }) as unknown as AppConfig;
  const request = (appConfig: Pick<AppConfig, 'config' | 'speech'>) => {
    const options = {};
    applySpeechTransport(options, url(), getSpeechTransport(appConfig, 'stt', 'openai'));
    return axios.get(url(), options);
  };

  it('checks a host from a stored override before the proxy is asked for it', async () => {
    useProxy();
    resolveTo('10.0.0.5');
    await expect(request(stored())).rejects.toMatchObject({ code: 'ESSRF' });
    expect([...tunnels, ...forwarded]).toEqual([]);
  });

  it('sends the proxy the checked address of a host from a stored override', async () => {
    useProxy();
    resolveTo('8.8.8.8');
    await expect(request(stored())).resolves.toMatchObject({ data: 'audio' });
    expect(tunnels).toEqual([`8.8.8.8:${port}`]);
  });

  it('leaves a host that librechat.yaml sets for the proxy to resolve', async () => {
    useProxy();
    const lookup = jest.spyOn(dns, 'lookup');
    const speech = { stt: { openai: { url: url() } } };
    const appConfig = { config: { speech }, speech } as unknown as AppConfig;
    await expect(request(appConfig)).resolves.toMatchObject({ data: 'forwarded' });
    expect(forwarded).toEqual([url()]);
    expect(lookup).not.toHaveBeenCalledWith(
      'speech.example.com',
      expect.anything(),
      expect.anything(),
    );
  });

  it('treats an overridden url or instance as a stored host', () => {
    const transport = (yaml: object, merged: object) =>
      getSpeechTransport(
        {
          config: { speech: { tts: { openai: yaml, azureOpenAI: yaml } } },
          speech: { tts: { openai: merged, azureOpenAI: merged } },
        } as unknown as AppConfig,
        'tts',
        'azureOpenAI',
      ).operatorHost;
    expect(transport({ instanceName: 'ours' }, { instanceName: 'ours' })).toBe(true);
    expect(transport({ instanceName: 'ours' }, { instanceName: 'theirs' })).toBe(false);
    expect(transport({ url: 'https://a.example' }, { url: 'https://b.example' })).toBe(false);
    expect(getSpeechTransport(stored(), 'stt', 'openai').operatorHost).toBe(false);
  });

  it.each(['direct', 'proxied'])('checks the address of a %s axios request', async (mode) => {
    if (mode === 'proxied') useProxy();
    resolveTo('127.0.0.1');
    await expect(axios.get(url(), guardStoredRequest({}, url()))).rejects.toMatchObject({
      code: 'ESSRF',
    });
    const allowed = guardStoredRequest({}, url(), [`speech.example.com:${port}`]);
    await expect(axios.get(url(), allowed)).resolves.toMatchObject({ data: 'audio' });
    expect(hits).toEqual(['/speech']);
  });

  it.each(['direct', 'proxied'])('checks the address of a %s fetch', async (mode) => {
    if (mode === 'proxied') useProxy();
    resolveTo('127.0.0.1');
    await expect(fetch(url(), createSSRFSafeFetchOptions(url()))).rejects.toMatchObject({
      cause: { code: 'ESSRF' },
    });
    expect(hits).toEqual([]);

    const options = createSSRFSafeFetchOptions(url(), [`speech.example.com:${port}`]);
    const response = await fetch(url(), options);
    await expect(response.text()).resolves.toBe('audio');
    await expect(fetch(new URL('/moved', url()), options)).rejects.toThrow();
    expect(hits).toEqual(['/speech', '/moved']);
    await options.dispatcher.close();
  });
});
