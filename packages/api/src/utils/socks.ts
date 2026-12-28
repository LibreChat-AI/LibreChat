import { isIP } from 'node:net';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { Agent, buildConnector, Socks5ProxyAgent } from 'undici';
import type { ConnectionOptions } from 'node:tls';
import type { ProxyAgent } from 'undici';
import type { Socket } from 'node:net';

/** Whether a proxy URL names a SOCKS proxy of any version. */
export const isSocksProxy = (proxyUrl?: string): boolean =>
  /^socks(4a?|5h?)?:/i.test(proxyUrl ?? '');

const SOCKS4_UNSUPPORTED =
  'SOCKS4 proxies are not supported; use a socks5:// or an HTTP or HTTPS proxy';

/** Said wherever a request whose address is checked meets a SOCKS proxy. */
export const SOCKS_ADDRESS_CHECK =
  'SOCKS proxies are not supported for requests whose address is checked; use an HTTP or HTTPS proxy';

/** Agents that check the address they connect to, so no one replaces them without knowing. */
const addressChecked = new WeakSet<object>();

export function markAddressChecked(agent: object): void {
  addressChecked.add(agent);
}

export function isAddressCheckedAgent(agent: unknown): boolean {
  return typeof agent === 'object' && agent != null && addressChecked.has(agent);
}

/** A proxy address that cannot be parsed is reported as one, before anything tries to use it. */
export function assertProxyUrl(proxyUrl: string): void {
  if (!URL.canParse(proxyUrl)) {
    throw new Error('Invalid proxy URL');
  }
}

/** A proxy URL without its login, for parts that must not hold one or cannot decode it. */
export const withoutLogin = (proxyUrl: string): string => proxyUrl.replace(/\/\/[^/?#]*@/, '//');

/** An IPv6 address as a socket takes it: a URL keeps its brackets. */
export const unbracket = (host: string): string => host.replace(/^\[|\]$/g, '');

/** The login of a proxy URL as it was meant. A `%` that starts no escape was typed as is. */
const decodeLogin = (value: string): string =>
  value.replace(/(?:%[\da-f]{2})+/gi, (escapes) => {
    try {
      return decodeURIComponent(escapes);
    } catch {
      return escapes;
    }
  });

/** The step of undici's SOCKS agent that opens a tunnel; its types leave it out. */
type SocksClient = Socks5ProxyAgent & {
  createSocks5Connection(host: string, port: number): Promise<Socket>;
};

export type SocksOptions = Pick<
  ProxyAgent.Options,
  'headersTimeout' | 'bodyTimeout' | 'keepAliveTimeout' | 'keepAliveMaxTimeout' | 'requestTls'
> & { uri: string };

/**
 * The step that opens a tunnel to a target through a SOCKS proxy. `socks5h` is what undici already
 * does: the proxy is given the name and looks it up. The URL can carry a password: never log it.
 */
function createSocksTunnel(
  uri: string,
  connect?: buildConnector.BuildOptions,
): (host: string, port: number) => Promise<Socket> {
  assertProxyUrl(uri);
  if (/^socks4/i.test(uri)) {
    return () => Promise.reject(new Error(SOCKS4_UNSUPPORTED));
  }
  const proxy = uri.replace(/^socks5h:/i, 'socks5:');
  const { username, password } = new URL(proxy);
  const dial = buildConnector({ ...connect });
  const socks = new Socks5ProxyAgent(proxy, {
    username: decodeLogin(username),
    password: decodeLogin(password),
    connect: (target, callback) =>
      dial({ ...target, hostname: unbracket(target.hostname) }, callback),
  }) as SocksClient;
  return (host, port) => socks.createSocks5Connection(host, port);
}

/** A connector that goes through `tunnel`, over TLS when the target asks for it. */
function overTunnel(
  tunnel: ReturnType<typeof createSocksTunnel>,
  secure: buildConnector.connector,
): buildConnector.connector {
  return async (target, callback) => {
    const tls = target.protocol === 'https:';
    try {
      const port = Number(target.port) || (tls ? 443 : 80);
      const socket = await tunnel(target.hostname, port);
      if (tls) {
        secure({ ...target, httpSocket: socket }, callback);
        return;
      }
      callback(null, socket);
    } catch (error) {
      callback(error as Error, null);
    }
  };
}

/**
 * The dispatcher of a SOCKS proxy. undici still speaks SOCKS, but its own dispatcher asks the proxy
 * for an IPv6 target by its bracketed name, never times out the TLS handshake and ignores the
 * request timeouts, so the tunnel goes into a plain `Agent`, with the TLS connector an HTTP proxy
 * gets. `connect` configures the connection to the proxy.
 */
export function createSocksDispatcher(
  { uri, requestTls, ...options }: SocksOptions,
  connect?: buildConnector.BuildOptions,
): Agent {
  const tunnel = createSocksTunnel(uri, connect);
  return new Agent({ ...options, connect: overTunnel(tunnel, buildConnector({ ...requestTls })) });
}

/** The TLS settings a Node request carries, which an HTTP proxy agent hands to the handshake. */
function requestTlsOf(options: ConnectionOptions): buildConnector.BuildOptions | undefined {
  const { ca, cert, key, pfx, passphrase, ciphers, minVersion, maxVersion } = options;
  const { secureContext, rejectUnauthorized, checkServerIdentity } = options;
  const { crl, sigalgs, ecdhCurve, dhparam, secureOptions, secureProtocol } = options;
  const set = Object.entries({
    ca,
    cert,
    key,
    pfx,
    passphrase,
    ciphers,
    minVersion,
    maxVersion,
    secureContext,
    rejectUnauthorized,
    checkServerIdentity,
    crl,
    sigalgs,
    ecdhCurve,
    dhparam,
    secureOptions,
    secureProtocol,
  }).filter(([, value]) => value !== undefined);
  return set.length > 0 ? Object.fromEntries(set) : undefined;
}

/** What an agent's own options say about TLS to its targets, the name it asks them for included. */
export function agentTlsOf(options: ConnectionOptions): buildConnector.BuildOptions | undefined {
  const tls = requestTlsOf(options);
  const { servername } = options;
  return servername ? { ...tls, servername } : tls;
}

/**
 * The same tunnel as a Node agent, for axios, the AWS SDK and other `http.request` callers. It is
 * an `HttpsProxyAgent` so that it stands wherever one is expected. `own` holds the options of an
 * agent this one takes the place of: its TLS settings still apply to the target.
 */
export function createSocksAgent(
  uri: string,
  own: ConnectionOptions = {},
): HttpsProxyAgent<string> {
  const tunnel = createSocksTunnel(uri);
  const secure = buildConnector({});
  const agent = new (class extends HttpsProxyAgent<string> {
    override connect(...[, options]: Parameters<HttpsProxyAgent<string>['connect']>) {
      const hostname = unbracket(options.host ?? '');
      const servername = 'servername' in options ? options.servername : undefined;
      const tls = options.secureEndpoint ? requestTlsOf(options) : undefined;
      const connector = overTunnel(tunnel, tls ? buildConnector(tls) : secure);
      return new Promise<Socket>((resolve, reject) => {
        connector(
          {
            hostname,
            /* undici reads the certificate name from `host`, so an IPv6 literal keeps its brackets. */
            host: isIP(hostname) === 6 ? `[${hostname}]` : hostname,
            port: String(options.port),
            protocol: options.secureEndpoint ? 'https:' : 'http:',
            servername: servername || undefined,
          },
          (...[error, socket]) => (error ? reject(error) : resolve(socket)),
        );
      });
    }
  })(withoutLogin(uri));
  /** Node merges an agent's options into every request, which is how these reach the target. */
  Object.assign(agent.options, agentTlsOf(own));
  return agent;
}
