import { isIP } from 'node:net';
import { ProxyAgent } from 'undici';
import { logger } from '@librechat/data-schemas';
import type { Dispatcher } from 'undici';
import type { BlockedDestinationHandler } from '~/auth';
import type { ParsedServerConfig } from './types';
import { assertProxyUrl, createSocksDispatcher, isSocksProxy, unbracket } from '~/utils/socks';
import { createSSRFSafeUndiciConnect, isSSRFTarget } from '~/auth';
import { isAddressAllowed } from '~/auth/domain';
import { getOAuthUrlPort } from './oauth/url';
import { processMCPEnv } from '~/utils/env';
import { isUserSourced } from './utils';

/** The proxy an MCP server's own config sets. Its URL can carry a password: never log it. */
export interface MCPServerProxy {
  proxyUrl: string;
  /** librechat.yaml does not set this proxy, so its address must be public or exempt. */
  checked?: boolean;
}

/** The proxy of a config whose variables are resolved, as a connection has it. */
export function getServerProxy(config: ParsedServerConfig): MCPServerProxy | undefined {
  const proxyUrl = 'proxy' in config && typeof config.proxy === 'string' ? config.proxy.trim() : '';
  if (!proxyUrl) {
    return undefined;
  }
  const checked = config.storedProxy === true || isUserSourced(config);
  return { proxyUrl, ...(checked && { checked }) };
}

/** The proxy of a config as the registry or the database holds it, with its variables unresolved. */
export function resolveServerProxy(config: ParsedServerConfig): MCPServerProxy | undefined {
  if (!('proxy' in config) || !config.proxy) {
    return undefined;
  }
  const { proxy, source, dbId, storedProxy } = config;
  const resolved = processMCPEnv({
    options: { type: 'streamable-http', url: '', proxy, source, dbId },
  });
  return getServerProxy({ ...resolved, source, dbId, storedProxy } as ParsedServerConfig);
}

/** The port a proxy connection uses; SOCKS has its own default. */
function getProxyPort(proxyUrl: string): string {
  assertProxyUrl(proxyUrl);
  return getOAuthUrlPort(new URL(proxyUrl)) || '1080';
}

/** The connector that checks a proxy librechat.yaml does not set, on the address it connects to. */
export function getProxyConnect(
  proxy: Partial<MCPServerProxy> | undefined,
  allowedAddresses?: string[] | null,
): ReturnType<typeof createSSRFSafeUndiciConnect> | undefined {
  if (!proxy?.proxyUrl || !proxy.checked) {
    return undefined;
  }
  return createSSRFSafeUndiciConnect(allowedAddresses, getProxyPort(proxy.proxyUrl));
}

/**
 * The dispatcher of a proxy, with the connector of {@link getProxyConnect} when it has one.
 * `ProxyAgent` takes that only as `proxyTls`, which makes it speak TLS to a SOCKS proxy.
 */
export function createProxyAgent(
  options: ProxyAgent.Options & { uri: string },
  connect?: ReturnType<typeof getProxyConnect>,
): Dispatcher {
  assertProxyUrl(options.uri);
  if (isSocksProxy(options.uri)) {
    const { uri, headersTimeout, bodyTimeout, keepAliveTimeout, keepAliveMaxTimeout, requestTls } =
      options;
    return createSocksDispatcher(
      { uri, headersTimeout, bodyTimeout, keepAliveTimeout, keepAliveMaxTimeout, requestTls },
      connect,
    );
  }
  return new ProxyAgent(connect ? { ...options, proxyTls: connect } : options);
}

/** Refuses such a proxy by name or IP literal, which a connection does not look up. */
export function assertProxyAllowed(
  proxy: Partial<MCPServerProxy> | undefined,
  allowedAddresses?: string[] | null,
): void {
  if (!proxy?.proxyUrl || !proxy.checked) {
    return;
  }
  assertProxyUrl(proxy.proxyUrl);
  const { hostname } = new URL(proxy.proxyUrl);
  if (isSSRFTarget(hostname, allowedAddresses, getProxyPort(proxy.proxyUrl))) {
    throw new Error(
      'SSRF protection: the MCP proxy must have a public address, or be listed in mcpSettings.allowedAddresses in librechat.yaml',
    );
  }
}

/** Whether a proxy opens tunnels with CONNECT, so it can be given an address instead of a name. */
export function isHttpProxy(proxyUrl: string): boolean {
  return /^https?:/i.test(proxyUrl.trim());
}

/**
 * Whether a proxy gets the address checked here instead of the host name. A host that
 * `allowedAddresses` lists goes by its name, so the proxy can resolve what only it knows.
 */
export function usesCheckedAddress(
  proxyUrl: string | undefined,
  target: string | URL,
  allowedAddresses?: string[] | null,
): boolean {
  if (!proxyUrl || !isHttpProxy(proxyUrl)) {
    return false;
  }
  const url = new URL(target);
  return !isAddressAllowed(url.hostname, allowedAddresses, getOAuthUrlPort(url));
}

/** Whether a SOCKS proxy would look up this name unchecked: it gets only a literal or a listed host. */
export function isUncheckedName(
  proxyUrl: string,
  target: string | URL,
  allowedAddresses?: string[] | null,
): boolean {
  const url = new URL(target);
  return (
    !isHttpProxy(proxyUrl) &&
    !isIP(unbracket(url.hostname)) &&
    !isAddressAllowed(url.hostname, allowedAddresses, getOAuthUrlPort(url))
  );
}

/** A failed lookup looks like an outage to the caller, so the log says how to let the proxy do it. */
export const reportUnresolvedTarget: BlockedDestinationHandler = (host, port, reason) => {
  if (reason !== 'unresolved') {
    return;
  }
  logger.warn(
    `[MCP] "${host}" could not be looked up here, so it was not requested through the proxy. If only the proxy can resolve it, list "${host}:${port}" in mcpSettings.allowedAddresses.`,
  );
};
