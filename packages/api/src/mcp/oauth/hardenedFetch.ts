import { isIP } from 'node:net';
import { Agent, ProxyAgent } from 'undici';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport';
import type { Dispatcher } from 'undici';
import {
  isSSRFTarget,
  isOAuthUrlAllowed,
  createSSRFSafeProxyAgent,
  createSSRFSafeUndiciConnect,
} from '~/auth';
import { isHttpProxy, reportUnresolvedTarget, usesCheckedAddress } from '../proxy';
import { getProxyUrlForUrl } from '~/utils/proxy';
import { getOAuthUrlPort } from './url';

type FetchInitWithDispatcher = RequestInit & {
  dispatcher?: Dispatcher;
};

const MAX_OAUTH_DISPATCHERS = 64;
const oauthDispatchers = new Map<string, Agent | ProxyAgent>();

function getDispatcherCacheKey(route: string, allowedAddresses?: string[] | null): string {
  const normalizedAddresses = Array.isArray(allowedAddresses)
    ? [...new Set(allowedAddresses)].sort().join('\n')
    : '';
  return `${route}\0${normalizedAddresses}`;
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

/** The HTTP(S) proxy of the environment for this URL. SOCKS does not carry OAuth requests. */
function getOAuthProxy(url: URL): string | undefined {
  const proxy = getProxyUrlForUrl(url);
  return proxy && isHttpProxy(proxy) ? proxy : undefined;
}

function createOAuthDispatcher(
  port: string,
  allowedAddresses: string[] | null | undefined,
  proxy: string | undefined,
  checkedAddress: boolean,
): Agent | ProxyAgent {
  if (!proxy) {
    return new Agent({ connect: createSSRFSafeUndiciConnect(allowedAddresses, port) });
  }
  return checkedAddress
    ? createSSRFSafeProxyAgent(proxy, allowedAddresses, {}, null, reportUnresolvedTarget)
    : new ProxyAgent(proxy);
}

function getOAuthDispatcher(
  url: string | URL,
  allowedDomains?: string[] | null,
  allowedAddresses?: string[] | null,
): Agent | ProxyAgent {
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
  const proxy = getOAuthProxy(parsedUrl);
  const checkedAddress = usesCheckedAddress(proxy, parsedUrl, effectiveAddresses);
  const route = proxy ? `${proxy}\0${checkedAddress ? 'checked' : 'named'}` : port;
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

  const dispatcher = createOAuthDispatcher(port, effectiveAddresses, proxy, checkedAddress);
  oauthDispatchers.set(cacheKey, dispatcher);
  return dispatcher;
}

export function createHardenedOAuthFetch({
  allowedDomains,
  allowedAddresses,
}: {
  allowedDomains?: string[] | null;
  allowedAddresses?: string[] | null;
} = {}): FetchLike {
  return async (url: string | URL, init?: RequestInit): Promise<Response> => {
    const dispatcher = getOAuthDispatcher(url, allowedDomains, allowedAddresses);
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
