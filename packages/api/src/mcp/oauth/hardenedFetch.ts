import { Agent } from 'undici';
import { isIP } from 'node:net';
import { logger } from '@librechat/data-schemas';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport';
import type { Dispatcher } from 'undici';
import type { MCPServerProxy } from '../proxy';
import {
  isHttpProxy,
  getProxyConnect,
  isUncheckedName,
  createProxyAgent,
  assertProxyAllowed,
  usesCheckedAddress,
  reportUnresolvedTarget,
} from '../proxy';
import {
  isSSRFTarget,
  isOAuthUrlAllowed,
  createSSRFSafeProxyAgent,
  createSSRFSafeUndiciConnect,
} from '~/auth';
import { getProxyUrlForUrl } from '~/utils/proxy';
import { isSocksProxy } from '~/utils/socks';
import { getOAuthUrlPort } from './url';

type FetchInitWithDispatcher = RequestInit & {
  dispatcher?: Dispatcher;
};

export interface HardenedOAuthFetchOptions {
  allowedDomains?: string[] | null;
  allowedAddresses?: string[] | null;
  /** The proxy the server's config sets; without one, the environment's applies. */
  proxy?: MCPServerProxy;
}

type ManagedDispatcher = Agent | ReturnType<typeof createProxyAgent>;

const MAX_OAUTH_DISPATCHERS = 64;
const oauthDispatchers = new Map<string, ManagedDispatcher>();

function normalizeAddresses(allowedAddresses?: string[] | null): string {
  return Array.isArray(allowedAddresses) ? [...new Set(allowedAddresses)].sort().join('\n') : '';
}

function getDispatcherCacheKey(route: string, allowedAddresses?: string[] | null): string {
  return `${route}\0${normalizeAddresses(allowedAddresses)}`;
}

function evictOldestDispatcher(): void {
  const oldestKey = oauthDispatchers.keys().next().value as string | undefined;
  if (!oldestKey) {
    return;
  }

  const dispatcher = oauthDispatchers.get(oldestKey);
  oauthDispatchers.delete(oldestKey);
  dispatcher?.destroy();
}

/** The proxy of the environment for this URL, under the SOCKS rule of a server's own proxy. */
function getEnvironmentRoute(
  url: URL,
  targetAddresses: string[] | null | undefined,
): string | undefined {
  const proxy = getProxyUrlForUrl(url);
  if (!proxy || (!isHttpProxy(proxy) && !isSocksProxy(proxy))) {
    return undefined;
  }
  if (isUncheckedName(proxy, url, targetAddresses)) {
    const target = `${url.hostname}:${getOAuthUrlPort(url)}`;
    logger.warn(
      `[MCP] "${url.hostname}" was not requested through the SOCKS proxy of the environment, which would look it up unchecked. List "${target}" in mcpSettings.allowedAddresses, and allow the host in mcpSettings.allowedDomains if that is set, or list the host in NO_PROXY.`,
    );
    throw new Error(`OAuth endpoint "${target}" must be listed to be reached through SOCKS`);
  }
  return proxy;
}

/** A server's own proxy, under the rules its MCP requests follow, else the environment's. */
function getProxyRoute(
  url: URL,
  proxy: MCPServerProxy | undefined,
  allowedAddresses: string[] | null | undefined,
  targetAddresses: string[] | null | undefined,
): string | undefined {
  if (!proxy) {
    return getEnvironmentRoute(url, targetAddresses);
  }
  /** The parse error of Node carries the whole value, password included. */
  if (!URL.canParse(proxy.proxyUrl)) {
    throw new Error('The proxy of this MCP server is not a valid URL');
  }
  assertProxyAllowed(proxy, allowedAddresses);
  if (isUncheckedName(proxy.proxyUrl, url, targetAddresses)) {
    const target = `${url.hostname}:${getOAuthUrlPort(url)}`;
    logger.warn(
      `[MCP] "${url.hostname}" was not requested through the SOCKS proxy of this server, which would look it up unchecked. List "${target}" in mcpSettings.allowedAddresses, and allow the host in mcpSettings.allowedDomains if that is set.`,
    );
    throw new Error(`OAuth endpoint "${target}" must be listed to be reached through SOCKS`);
  }
  return proxy.proxyUrl;
}

function createOAuthDispatcher(
  port: string,
  allowedAddresses: string[] | null | undefined,
  proxy: string | undefined,
  checkedAddress: boolean,
  proxyConnect: ReturnType<typeof getProxyConnect>,
): ManagedDispatcher {
  if (!proxy) {
    return new Agent({ connect: createSSRFSafeUndiciConnect(allowedAddresses, port) });
  }
  if (!checkedAddress) {
    return createProxyAgent({ uri: proxy }, proxyConnect);
  }
  const options = proxyConnect ? { proxyTls: proxyConnect } : {};
  return createSSRFSafeProxyAgent(proxy, allowedAddresses, options, null, reportUnresolvedTarget);
}

function getOAuthDispatcher(
  url: string | URL,
  { allowedDomains, allowedAddresses, proxy: serverProxy }: HardenedOAuthFetchOptions,
): ManagedDispatcher {
  const parsedUrl = url instanceof URL ? url : new URL(url);
  const port = getOAuthUrlPort(parsedUrl);
  const domainsRestricted = Array.isArray(allowedDomains) && allowedDomains.length > 0;
  const effectiveAddresses =
    !domainsRestricted || isOAuthUrlAllowed(url.toString(), allowedDomains)
      ? allowedAddresses
      : null;
  const literalHost = parsedUrl.hostname.replace(/^\[|\]$/g, '');
  if (isIP(literalHost) && isSSRFTarget(literalHost, effectiveAddresses, port)) {
    throw new Error('OAuth endpoint targets a blocked address');
  }
  const proxy = getProxyRoute(parsedUrl, serverProxy, allowedAddresses, effectiveAddresses);
  const checkedAddress = usesCheckedAddress(proxy, parsedUrl, effectiveAddresses);
  const proxyConnect = getProxyConnect(serverProxy, allowedAddresses);
  /** A proxy checked against the exemptions is not shared with a caller that has others. */
  const proxyPolicy = proxyConnect ? `stored\0${normalizeAddresses(allowedAddresses)}` : 'trusted';
  const route = proxy ? `${proxy}\0${checkedAddress ? 'checked' : 'named'}\0${proxyPolicy}` : port;
  const cacheKey = getDispatcherCacheKey(route, effectiveAddresses);
  const cached = oauthDispatchers.get(cacheKey);
  if (cached) {
    oauthDispatchers.delete(cacheKey);
    oauthDispatchers.set(cacheKey, cached);
    return cached;
  }

  if (oauthDispatchers.size >= MAX_OAUTH_DISPATCHERS) {
    evictOldestDispatcher();
  }

  const dispatcher = createOAuthDispatcher(
    port,
    effectiveAddresses,
    proxy,
    checkedAddress,
    proxyConnect,
  );
  oauthDispatchers.set(cacheKey, dispatcher);
  return dispatcher;
}

export function createHardenedOAuthFetch(options: HardenedOAuthFetchOptions = {}): FetchLike {
  return async (url: string | URL, init?: RequestInit): Promise<Response> => {
    const dispatcher = getOAuthDispatcher(url, options);
    const fetchInit: FetchInitWithDispatcher = { ...init, dispatcher, redirect: 'error' };
    return fetch(url, fetchInit);
  };
}

export function resetHardenedOAuthFetchDispatchers(): void {
  for (const dispatcher of oauthDispatchers.values()) {
    dispatcher.destroy();
  }
  oauthDispatchers.clear();
}
