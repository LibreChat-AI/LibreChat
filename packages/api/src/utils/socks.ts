import { Agent, buildConnector, Socks5ProxyAgent } from 'undici';
import type { ProxyAgent } from 'undici';
import type { Socket } from 'node:net';

/** Whether a proxy URL speaks SOCKS, as undici decides it. */
export const isSocksProxy = (proxyUrl?: string): boolean => /^socks5?:/i.test(proxyUrl ?? '');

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
 * The dispatcher of a SOCKS proxy. undici still speaks SOCKS, but its own dispatcher asks the proxy
 * for an IPv6 target by its bracketed name, never times out the TLS handshake and ignores the
 * request timeouts, so the tunnel goes into a plain `Agent`, with the TLS connector an HTTP proxy
 * gets. `connect` configures the connection to the proxy. The URL can carry a password: never log it.
 */
export function createSocksDispatcher(
  { uri, requestTls, ...options }: SocksOptions,
  connect?: buildConnector.BuildOptions,
): Agent {
  const { username, password } = new URL(uri);
  const dial = buildConnector({ ...connect });
  const socks = new Socks5ProxyAgent(uri, {
    username: decodeLogin(username),
    password: decodeLogin(password),
    connect: (target, callback) =>
      dial({ ...target, hostname: unbracket(target.hostname) }, callback),
  }) as SocksClient;
  const secure = buildConnector({ ...requestTls });
  return new Agent({
    ...options,
    connect: async (target, callback) => {
      const tls = target.protocol === 'https:';
      try {
        const port = Number(target.port) || (tls ? 443 : 80);
        const socket = await socks.createSocks5Connection(target.hostname, port);
        if (tls) {
          secure({ ...target, httpSocket: socket }, callback);
          return;
        }
        callback(null, socket);
      } catch (error) {
        callback(error as Error, null);
      }
    },
  });
}
