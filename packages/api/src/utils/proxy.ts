import { HttpsProxyAgent } from 'https-proxy-agent';
import { Agent, EnvHttpProxyAgent, Pool, ProxyAgent } from 'undici';
import { kHttpProxyAgent, kHttpsProxyAgent } from 'undici/lib/core/symbols';
import type { AxiosRequestConfig, AxiosProxyConfig } from 'axios';
import type { Dispatcher } from 'undici';
import { createSocksDispatcher, isSocksProxy } from './socks';

export type ProxyEnvConfig = {
  httpProxy?: string;
  httpsProxy?: string;
  noProxy?: string;
};

type HttpsProxyAgentInstance = InstanceType<typeof HttpsProxyAgent>;
type ProxyResolution = {
  proxyUrl?: string;
  bypassed: boolean;
};

const directDispatchers = new Map<string, Agent>();
const envProxyDispatchers = new Map<string, EnvHttpProxyAgent>();
const explicitDispatchers = new Map<string, Dispatcher>();
const httpsProxyAgents = new Map<string, HttpsProxyAgentInstance>();

function getTrimmedEnv(...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = process.env[key]?.trim();
    if (value) return value;
  }
  return undefined;
}

export function getProxyEnvConfig(): ProxyEnvConfig | undefined {
  const proxy = getTrimmedEnv('PROXY', 'proxy');
  const noProxy = getTrimmedEnv('no_proxy', 'NO_PROXY');

  if (proxy) {
    return { httpProxy: proxy, httpsProxy: proxy, noProxy };
  }

  const httpProxy = getTrimmedEnv('http_proxy', 'HTTP_PROXY');
  const httpsProxy = getTrimmedEnv('https_proxy', 'HTTPS_PROXY');
  if (!httpProxy && !httpsProxy) return undefined;

  return { httpProxy, httpsProxy, noProxy };
}

function getProxyConfigKey(config: ProxyEnvConfig): string {
  return [config.httpProxy ?? '', config.httpsProxy ?? '', config.noProxy ?? ''].join('|');
}

export interface DispatcherTimeoutOptions {
  bodyTimeout?: number;
  headersTimeout?: number;
}

/** Discard extra runtime properties too: TypeScript cannot prevent structurally wider callers. */
function pickDispatcherTimeouts({
  bodyTimeout,
  headersTimeout,
}: DispatcherTimeoutOptions): DispatcherTimeoutOptions {
  return {
    ...(bodyTimeout != null ? { bodyTimeout } : {}),
    ...(headersTimeout != null ? { headersTimeout } : {}),
  };
}

function getDispatcherOptionsKey(options: DispatcherTimeoutOptions): string {
  return `${options.bodyTimeout ?? ''}|${options.headersTimeout ?? ''}`;
}

/** How long undici's own client waits for a proxy to answer CONNECT unless it is told otherwise. */
const TUNNEL_HEADERS_TIMEOUT_MS = 300_000;

export function getTunnelHeadersTimeout(headersTimeout?: number): number {
  return headersTimeout && headersTimeout < TUNNEL_HEADERS_TIMEOUT_MS
    ? headersTimeout
    : TUNNEL_HEADERS_TIMEOUT_MS;
}

/**
 * `ProxyAgent` opens each CONNECT tunnel through a client it builds from `{ connect }` alone, so
 * `headersTimeout` bounds the request inside the tunnel but not the handshake with the proxy. A
 * proxy that accepts the connection and never answers then holds the handshake open for undici's
 * 300 s default, however short the timeout configured for the request. This gives that client the
 * configured headers timeout. It only tightens the handshake: a disabled or longer timeout keeps
 * the default, so a hung proxy never waits longer than it did before.
 */
export function getTunnelOptions({
  headersTimeout,
}: DispatcherTimeoutOptions): Pick<ProxyAgent.Options, 'clientFactory'> {
  const timeout = getTunnelHeadersTimeout(headersTimeout);
  return timeout === TUNNEL_HEADERS_TIMEOUT_MS
    ? {}
    : { clientFactory: (origin, opts) => new Pool(origin, { ...opts, headersTimeout: timeout }) };
}

export function getDirectDispatcher(options: DispatcherTimeoutOptions = {}): Dispatcher {
  options = pickDispatcherTimeouts(options);
  const key = getDispatcherOptionsKey(options);
  const cached = directDispatchers.get(key);
  if (cached) return cached;

  const dispatcher = new Agent(options);
  directDispatchers.set(key, dispatcher);
  return dispatcher;
}

/**
 * A SOCKS URL without its login. `EnvHttpProxyAgent` decodes one as it is built and throws on a `%`
 * that starts no escape, and {@link routeSocksProxies} replaces the agent it built for that URL.
 */
function withoutSocksLogin(proxyUrl?: string): string | undefined {
  return isSocksProxy(proxyUrl) ? proxyUrl?.replace(/\/\/[^/?#]*@/, '//') : proxyUrl;
}

/**
 * Gives the SOCKS proxies of an `EnvHttpProxyAgent` the dispatcher of {@link createSocksDispatcher}.
 * The agent still picks the route of each request (`NO_PROXY`, then the HTTP or the HTTPS proxy,
 * which is the HTTP one when unset), and HTTP proxies keep the agents it built.
 */
function routeSocksProxies(
  agent: EnvHttpProxyAgent,
  { httpProxy, httpsProxy = httpProxy }: ProxyEnvConfig,
  options: DispatcherTimeoutOptions,
): void {
  const routes = agent as unknown as {
    [kHttpProxyAgent]: Dispatcher;
    [kHttpsProxyAgent]: Dispatcher;
  };
  if (httpProxy && isSocksProxy(httpProxy)) {
    routes[kHttpProxyAgent] = createSocksDispatcher({ uri: httpProxy, ...options });
  }
  if (httpsProxy && isSocksProxy(httpsProxy)) {
    routes[kHttpsProxyAgent] =
      httpsProxy === httpProxy
        ? routes[kHttpProxyAgent]
        : createSocksDispatcher({ uri: httpsProxy, ...options });
  }
}

export function getEnvProxyDispatcher(
  options: DispatcherTimeoutOptions = {},
): Dispatcher | undefined {
  options = pickDispatcherTimeouts(options);
  const proxyConfig = getProxyEnvConfig();
  if (!proxyConfig) return undefined;

  const key = `${getProxyConfigKey(proxyConfig)}|${getDispatcherOptionsKey(options)}`;
  const cached = envProxyDispatchers.get(key);
  if (cached) return cached;

  const dispatcher = new EnvHttpProxyAgent({
    ...proxyConfig,
    httpProxy: withoutSocksLogin(proxyConfig.httpProxy),
    httpsProxy: withoutSocksLogin(proxyConfig.httpsProxy),
    ...options,
    ...getTunnelOptions(options),
  });
  routeSocksProxies(dispatcher, proxyConfig, options);
  envProxyDispatchers.set(key, dispatcher);
  return dispatcher;
}

function getExplicitProxyDispatcher(
  proxyUrl: string,
  options: DispatcherTimeoutOptions,
): Dispatcher {
  options = pickDispatcherTimeouts(options);
  const key = `${proxyUrl}|${getDispatcherOptionsKey(options)}`;
  const cached = explicitDispatchers.get(key);
  if (cached) return cached;

  const dispatcher = isSocksProxy(proxyUrl)
    ? createSocksDispatcher({ uri: proxyUrl, ...options })
    : createHttpProxyDispatcher(proxyUrl, options);
  explicitDispatchers.set(key, dispatcher);
  return dispatcher;
}

function createHttpProxyDispatcher(
  proxyUrl: string,
  options: DispatcherTimeoutOptions,
): ProxyAgent {
  return Object.keys(options).length === 0
    ? new ProxyAgent(proxyUrl)
    : new ProxyAgent({ uri: proxyUrl, ...options, ...getTunnelOptions(options) });
}

export function getProxyDispatcher(
  proxyUrl?: string | null,
  options: DispatcherTimeoutOptions = {},
): Dispatcher | undefined {
  const trimmedProxy = proxyUrl?.trim();
  if (!trimmedProxy) return getEnvProxyDispatcher(options);

  const proxyConfig = getProxyEnvConfig();
  if (proxyConfig?.httpProxy === trimmedProxy && proxyConfig?.httpsProxy === trimmedProxy) {
    return getEnvProxyDispatcher(options);
  }

  return getExplicitProxyDispatcher(trimmedProxy, options);
}

function parseUrl(value: string | URL | undefined): URL | undefined {
  if (!value) return undefined;
  if (value instanceof URL) return value;
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

function normalizeHostname(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
}

function getDefaultPort(protocol: string): number {
  if (protocol === 'http:' || protocol === 'ws:') return 80;
  if (protocol === 'https:' || protocol === 'wss:') return 443;
  return 0;
}

function getNoProxyEntry(entry: string): { host: string; port: number } {
  const trimmed = entry.trim();
  const bracketed = trimmed.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (bracketed) {
    return {
      host: normalizeHostname(bracketed[1]),
      port: bracketed[2] ? Number.parseInt(bracketed[2], 10) : 0,
    };
  }

  const parsed = (trimmed.match(/:/g) ?? []).length === 1 ? trimmed.match(/^(.+):(\d+)$/) : null;
  const host = normalizeHostname(parsed ? parsed[1] : trimmed);
  return {
    host: host === '*' ? host : host.replace(/^\*\.?/, '.'),
    port: parsed ? Number.parseInt(parsed[2], 10) : 0,
  };
}

function hostMatchesNoProxy(hostname: string, entryHost: string): boolean {
  if (!entryHost) return false;
  if (entryHost === '*') return true;

  const normalizedEntry = entryHost.startsWith('.') ? entryHost.slice(1) : entryHost;
  return hostname === normalizedEntry || hostname.endsWith(`.${normalizedEntry}`);
}

export function shouldBypassProxy(targetUrl: string | URL, noProxy?: string): boolean {
  if (!noProxy?.trim()) return false;

  const url = parseUrl(targetUrl);
  if (!url) return false;

  const hostname = normalizeHostname(url.hostname);
  const port = Number.parseInt(url.port, 10) || getDefaultPort(url.protocol);

  return noProxy
    .split(/[\s,]+/)
    .filter(Boolean)
    .some((entry) => {
      const parsed = getNoProxyEntry(entry);
      return parsed.port > 0 && parsed.port !== port
        ? false
        : hostMatchesNoProxy(hostname, parsed.host);
    });
}

function getProxyResolution(targetUrl?: string | URL): ProxyResolution {
  const proxyConfig = getProxyEnvConfig();
  if (!proxyConfig) return { bypassed: false };

  const url = parseUrl(targetUrl);
  if (url && shouldBypassProxy(url, proxyConfig.noProxy)) {
    return { bypassed: true };
  }

  if (!url) return { proxyUrl: proxyConfig.httpsProxy ?? proxyConfig.httpProxy, bypassed: false };
  if (url.protocol === 'http:' || url.protocol === 'ws:') {
    return { proxyUrl: proxyConfig.httpProxy, bypassed: false };
  }
  if (url.protocol === 'https:' || url.protocol === 'wss:') {
    return { proxyUrl: proxyConfig.httpsProxy ?? proxyConfig.httpProxy, bypassed: false };
  }
  return { bypassed: false };
}

export function getProxyUrlForUrl(targetUrl?: string | URL): string | undefined {
  return getProxyResolution(targetUrl).proxyUrl;
}

/** Select an explicit proxy for this target so the caller owns the direct fallback. */
export function getProxyDispatcherForUrl(target: string | URL): Dispatcher | undefined {
  const proxy = getProxyUrlForUrl(target);
  return proxy ? getExplicitProxyDispatcher(proxy, {}) : undefined;
}

export function getHttpsProxyAgent(targetUrl?: string | URL): HttpsProxyAgentInstance | undefined {
  const url = parseUrl(targetUrl);
  if (url && url.protocol !== 'https:' && url.protocol !== 'wss:') return undefined;

  const proxyUrl = getProxyUrlForUrl(targetUrl);
  if (!proxyUrl) return undefined;

  const cached = httpsProxyAgents.get(proxyUrl);
  if (cached) return cached;

  const agent = new HttpsProxyAgent(proxyUrl);
  httpsProxyAgents.set(proxyUrl, agent);
  return agent;
}

function getAxiosProxyConfig(proxyUrl: string): AxiosProxyConfig {
  const url = new URL(proxyUrl);
  const proxyConfig: Partial<AxiosProxyConfig> = {
    host: url.hostname.replace(/^\[|\]$/g, ''),
    protocol: url.protocol.replace(':', ''),
  };

  if (url.port) {
    proxyConfig.port = Number.parseInt(url.port, 10);
  }

  if (url.username || url.password) {
    proxyConfig.auth = {
      username: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
    };
  }

  return proxyConfig as AxiosProxyConfig;
}

export function applyAxiosProxyConfig(
  config: AxiosRequestConfig,
  targetUrl?: string | URL,
): AxiosRequestConfig {
  const resolution = getProxyResolution(targetUrl);
  if (resolution.bypassed) {
    config.proxy = false;
    return config;
  }

  const url = parseUrl(targetUrl);
  if (url && (url.protocol === 'http:' || url.protocol === 'ws:') && resolution.proxyUrl) {
    config.proxy = getAxiosProxyConfig(resolution.proxyUrl);
    return config;
  }

  const agent = getHttpsProxyAgent(targetUrl);
  if (!agent) return config;

  config.httpsAgent = agent;
  config.proxy = false;
  return config;
}

export function getOutboundDispatcher(options: DispatcherTimeoutOptions = {}): Dispatcher {
  return getEnvProxyDispatcher(options) ?? getDirectDispatcher(options);
}

export const getOpenIdProxyDispatcher: () => Dispatcher | undefined = getEnvProxyDispatcher;
