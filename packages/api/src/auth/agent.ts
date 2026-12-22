import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { checkServerIdentity } from 'node:tls';
import { Agent, Pool, ProxyAgent } from 'undici';
import { logger } from '@librechat/data-schemas';
import { HttpsProxyAgent } from 'https-proxy-agent';
import type { AxiosRequestConfig } from 'axios';
import type { LookupFunction } from 'node:net';
import type { Dispatcher } from 'undici';
import type { DispatcherTimeoutOptions } from '~/utils/proxy';
import {
  normalizePort,
  normalizeAllowedAddressesSet,
  isAddressInAllowedSet,
} from './allowedAddresses';
import { getProxyUrlForUrl, getTunnelHeadersTimeout } from '~/utils/proxy';
import { isPrivateIP } from './ip';

type LookupResult = string | dns.LookupAddress[];

/** Callers may show the message to a user, so only the server log names the address. */
function createSSRFLookupError(hostname: string, address: string): NodeJS.ErrnoException {
  logger.warn(`[SSRF] Connection refused: ${hostname} resolved to the blocked address ${address}`);
  return Object.assign(new Error(`SSRF protection: ${hostname} resolved to a blocked address`), {
    code: 'ESSRF',
  }) as NodeJS.ErrnoException;
}

function getBlockedLookupAddress(
  lookupResult: LookupResult,
  hostnameAllowed: boolean,
  exemptSet: Set<string> | null,
  normalizedPort: string,
): string | null {
  if (hostnameAllowed) {
    return null;
  }

  const addresses = Array.isArray(lookupResult)
    ? lookupResult.map(({ address }) => address)
    : [lookupResult];

  return (
    addresses.find(
      (address) =>
        isPrivateIP(address) && !isAddressInAllowedSet(address, exemptSet, normalizedPort),
    ) ?? null
  );
}

/**
 * Builds a DNS lookup wrapper that blocks resolution to private/reserved IP
 * addresses. When `allowedAddresses` is provided, hostname/IP + port pairs
 * matching the list bypass the block — admins can permit known-good internal
 * services (self-hosted Ollama, Docker host, etc.) without disabling SSRF
 * protection for every port on the same host.
 *
 * The exemption list is pre-normalized once at construction so the per-
 * connection lookup runs an O(1) Set membership check. Normalization and
 * scoping rules live in `./allowedAddresses`, shared with the preflight
 * helper in `./domain` so the two layers cannot diverge.
 */
function buildSSRFSafeLookup(
  allowedAddresses?: string[] | null,
  port?: string | number | null,
): LookupFunction {
  const exemptSet = normalizeAllowedAddressesSet(allowedAddresses);
  const normalizedPort = normalizePort(port);
  return (hostname, options, callback) => {
    const hostnameAllowed = isAddressInAllowedSet(hostname, exemptSet, normalizedPort);
    dns.lookup(hostname, options, (err, address, family) => {
      if (err) {
        callback(err, '', 0);
        return;
      }

      const blockedAddress = getBlockedLookupAddress(
        address,
        hostnameAllowed,
        exemptSet,
        normalizedPort,
      );
      if (blockedAddress) {
        callback(createSSRFLookupError(hostname, blockedAddress), blockedAddress, family);
        return;
      }

      callback(null, address, family);
    });
  };
}

/** Default lookup with no exemptions. Kept for callers that don't need allowedAddresses. */
const ssrfSafeLookup: LookupFunction = buildSSRFSafeLookup();

/** Connect options Node hands to `createConnection`; typed here because the seam is untyped. */
interface ConnectOptions {
  host?: unknown;
  port?: unknown;
  defaultPort?: unknown;
  socketPath?: unknown;
  lookup?: LookupFunction;
}

/** Internal agent shape exposing createConnection (exists at runtime but not in TS types) */
type AgentInternal = {
  createConnection: (options: ConnectOptions, oncreate?: unknown) => unknown;
};

function getConnectionPort(options: ConnectOptions): string {
  return normalizePort(options.port ?? options.defaultPort);
}

/**
 * Rejects a connection whose host is already an IP literal in blocked space.
 *
 * Node resolves nothing for a literal host, so the SSRF lookup below never runs for one.
 * Redirect hops reach this same `createConnection`, so checking here is what covers a
 * redirect whose target is a literal private address. Opt-in: a caller that reaches a
 * proxy or a deliberate private service by literal address must exempt it first, so
 * enabling this by default would break existing configurations.
 */
function assertLiteralHostAllowed(
  options: ConnectOptions,
  allowedAddresses?: string[] | null,
): void {
  /** A unix socket carries no host to validate, and these agents exist for http(s) URLs only. */
  if (options.socketPath != null) {
    throw createSSRFLookupError('socketPath', String(options.socketPath));
  }

  const host = typeof options.host === 'string' ? options.host.replace(/^\[|\]$/g, '') : '';
  if (host.length === 0 || !isIP(host)) {
    return;
  }

  const port = getConnectionPort(options);
  if (isAddressInAllowedSet(host, normalizeAllowedAddressesSet(allowedAddresses), port)) {
    return;
  }
  if (isPrivateIP(host)) {
    throw createSSRFLookupError(host, host);
  }
}

export interface SSRFProtectionOptions {
  /** Also reject IP-literal hosts, covering literal destinations and literal redirect targets. */
  blockLiteralHosts?: boolean;
}

/** Patches an agent instance to inject SSRF-safe DNS lookup at connect time */
function withSSRFProtection<T extends http.Agent>(
  agent: T,
  allowedAddresses?: string[] | null,
  options?: SSRFProtectionOptions,
): T {
  const internal = agent as unknown as AgentInternal;
  const origCreate = internal.createConnection.bind(agent);
  internal.createConnection = (connectOptions: ConnectOptions, oncreate?: unknown) => {
    if (options?.blockLiteralHosts) {
      assertLiteralHostAllowed(connectOptions, allowedAddresses);
    }
    connectOptions.lookup = allowedAddresses?.length
      ? buildSSRFSafeLookup(allowedAddresses, getConnectionPort(connectOptions))
      : ssrfSafeLookup;
    return origCreate(connectOptions, oncreate);
  };
  return agent;
}

/**
 * Creates HTTP and HTTPS agents that block TCP connections to private/reserved IP addresses.
 * Provides TOCTOU-safe SSRF protection by validating the resolved IP at connect time,
 * preventing DNS rebinding attacks where a hostname resolves to a public IP during
 * pre-validation but to a private IP when the actual connection is made.
 *
 * @param allowedAddresses - Optional admin exemption list of host:port pairs that bypass the block.
 * @param agentOptions - Agent options, e.g. `{ keepAlive: true }` to retain pooling that the
 *   default global agents provide and a bare `new http.Agent()` does not.
 */
export function createSSRFSafeAgents(
  allowedAddresses?: string[] | null,
  agentOptions?: (http.AgentOptions & https.AgentOptions) | null,
  protection?: SSRFProtectionOptions,
): {
  httpAgent: http.Agent;
  httpsAgent: https.Agent;
} {
  const options = agentOptions ?? undefined;
  return {
    httpAgent: withSSRFProtection(new http.Agent(options), allowedAddresses, protection),
    httpsAgent: withSSRFProtection(new https.Agent(options), allowedAddresses, protection),
  };
}

/**
 * Returns undici-compatible `connect` options with SSRF-safe DNS lookup.
 * Pass the result as the `connect` property when constructing an undici `Agent`.
 *
 * @param allowedAddresses - Optional admin exemption list of host:port pairs that bypass the block.
 */
export function createSSRFSafeUndiciConnect(
  allowedAddresses?: string[] | null,
  port?: string | number | null,
): {
  lookup: LookupFunction;
} {
  const lookup = allowedAddresses?.length
    ? buildSSRFSafeLookup(allowedAddresses, port)
    : ssrfSafeLookup;
  return { lookup };
}

/** Resolve the actual CONNECT destination locally. The proxy receives only the
 * approved address; Undici still verifies TLS against the original hostname. */
export function createSSRFSafeProxyAgent(
  proxy: string,
  allowedAddresses: string[] | null | undefined,
  timeouts: DispatcherTimeoutOptions = {},
  requestSignal?: AbortSignal | null,
): ProxyAgent {
  const { protocol } = new URL(proxy);
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw new Error('DNS-guarded Azure endpoints require an HTTP or HTTPS proxy');
  }
  return new ProxyAgent({
    uri: proxy,
    ...timeouts,
    clientFactory: (origin, options) =>
      new (class extends Pool {
        override async connect(request: Omit<Dispatcher.ConnectOptions, 'origin'>) {
          const controller = new AbortController();
          const abortRequest = () => controller.abort(requestSignal?.reason);
          if (requestSignal?.aborted) abortRequest();
          else requestSignal?.addEventListener('abort', abortRequest, { once: true });
          const timer = setTimeout(
            () => controller.abort(new DOMException('Proxy tunnel timed out', 'TimeoutError')),
            getTunnelHeadersTimeout(timeouts.headersTimeout),
          );
          timer.unref();
          const signal = controller.signal;
          try {
            signal.throwIfAborted();
            const target = new URL(`http://${request.path}`);
            const hostname = target.hostname.replace(/^\[|\]$/g, '');
            // URL normalizes an explicit :80 away.
            const port = target.port || '80';
            const lookup = buildSSRFSafeLookup(allowedAddresses, port);
            const addresses = await new Promise<LookupResult>((resolve, reject) => {
              lookup(hostname, { all: true }, (error, result) => {
                if (error) reject(error);
                else resolve(result);
              });
            });
            const approved = Array.isArray(addresses)
              ? addresses.map(({ address }) => address)
              : [addresses];
            for (const [index, address] of approved.entries()) {
              signal.throwIfAborted();
              const authority = `${isIP(address) === 6 ? `[${address}]` : address}:${port}`;
              const headers = { ...(request.headers as Record<string, string>), host: authority };
              const result = await super.connect({ ...request, path: authority, headers, signal });
              if (index === approved.length - 1 || ![502, 504].includes(result.statusCode)) {
                return result;
              }
              result.socket.destroy();
            }
            throw new Error('The proxy target did not resolve to an address');
          } finally {
            clearTimeout(timer);
            requestSignal?.removeEventListener('abort', abortRequest);
          }
        }
      })(origin, { ...options, headersTimeout: getTunnelHeadersTimeout(timeouts.headersTimeout) }),
  });
}

const dnsFailures = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'EAI_FAIL',
  'ENODATA',
  'ETIMEOUT',
  'ETIMEDOUT',
]);

interface NodeProxyAgentOptions {
  /** After a failed lookup, leave DNS and destination filtering to the proxy. */
  allowProxyDns?: boolean;
  /** Told the origin of a destination refused because its name could not be looked up here. */
  onUnresolved?: (origin: string) => void;
}

/** Hostname fallback delegates DNS and destination filtering to the configured proxy. */
export function createSSRFSafeNodeProxyAgent(
  proxy: string,
  allowedAddresses?: string[] | null,
  { allowProxyDns = false, onUnresolved }: NodeProxyAgentOptions = {},
): HttpsProxyAgent<string> {
  return new (class extends HttpsProxyAgent<string> {
    override async connect(...[request, options]: Parameters<HttpsProxyAgent<string>['connect']>) {
      const hostname = options.host?.replace(/^\[|\]$/g, '');
      if (!hostname) throw new Error('Missing proxy tunnel destination');
      const lookup = buildSSRFSafeLookup(allowedAddresses, options.port);
      const addresses = await new Promise<LookupResult>((resolve, reject) => {
        lookup(hostname, { all: true }, (error, result) => {
          if (!error) {
            resolve(result);
            return;
          }
          // Only a resolver failure can delegate DNS. A blocked answer (ESSRF) is final.
          if (!isIP(hostname) && dnsFailures.has(error.code ?? '')) {
            if (allowProxyDns) {
              resolve(hostname);
              return;
            }
            onUnresolved?.(
              `${options.secureEndpoint ? 'https' : 'http'}://${hostname}:${options.port}`,
            );
          }
          reject(error);
        });
      });
      const targets = Array.isArray(addresses)
        ? addresses.map(({ address }) => address)
        : [addresses];
      for (const [index, target] of targets.entries()) {
        if (request.destroyed) break;
        const tlsOptions = options.secureEndpoint
          ? {
              servername: isIP(hostname) ? undefined : hostname,
              checkServerIdentity: (
                _target: string,
                certificate: Parameters<typeof checkServerIdentity>[1],
              ) => checkServerIdentity(hostname, certificate),
            }
          : {};
        let statusCode: number | undefined;
        const recordStatus = (response: { statusCode: number }) => {
          statusCode = response.statusCode;
        };
        const existingListeners = new Set(request.rawListeners('socket'));
        request.once('proxyConnect', recordStatus);
        try {
          const socket = await super.connect(request, { ...options, ...tlsOptions, host: target });
          if (index === targets.length - 1 || (statusCode !== 502 && statusCode !== 504)) {
            return socket;
          }
          // The proxy agent attaches a replay listener for its synthetic error socket.
          // Discard it when retrying instead of replaying a failed CONNECT on a good socket.
          for (const listener of request.rawListeners('socket')) {
            if (!existingListeners.has(listener))
              request.removeListener('socket', listener as (...args: unknown[]) => void);
          }
          socket.destroy();
        } finally {
          request.removeListener('proxyConnect', recordStatus);
        }
      }
      throw new Error('The proxy tunnel was not started');
    }
  })(proxy);
}

/**
 * Attaches SSRF-safe HTTP(S) agents to an axios config for a direct request.
 * Rejects non-http(s) (and unparseable) target urls, since the agents validate
 * the resolved IP at connect time but never inspect the scheme. Sets
 * `maxRedirects: 0` unconditionally so a redirect cannot bypass that check, and
 * leaves the agents untouched when a proxy or agent is already set.
 *
 * @param config - The axios request config to mutate.
 * @param url - The request target URL (http/https only).
 * @param allowedAddresses - Optional admin exemption list of host:port pairs.
 */
export function applySSRFSafeAgentIfDirect(
  config: AxiosRequestConfig,
  url: string,
  allowedAddresses?: string[] | null,
): AxiosRequestConfig {
  const { protocol, hostname, port } = new URL(url);
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw new Error(`Unsupported URL scheme for SSRF-guarded request: ${protocol}`);
  }

  config.maxRedirects = 0;

  // Node skips the agent's custom DNS lookup for IP-literal hosts, and a configured proxy
  // connects on our behalf without running that check, so a literal private IP (e.g.
  // http://169.254.169.254) must be rejected before any proxy or agent early return.
  const literalHost = hostname.replace(/^\[|\]$/g, '');
  if (isIP(literalHost)) {
    const exemptSet = normalizeAllowedAddressesSet(allowedAddresses);
    const normalizedPort = normalizePort(port || (protocol === 'https:' ? '443' : '80'));
    const hostnameAllowed = isAddressInAllowedSet(literalHost, exemptSet, normalizedPort);
    const blockedAddress = getBlockedLookupAddress(
      literalHost,
      hostnameAllowed,
      exemptSet,
      normalizedPort,
    );
    if (blockedAddress) {
      throw createSSRFLookupError(literalHost, blockedAddress);
    }
  }

  if (config.httpsAgent || config.httpAgent || config.proxy) {
    return config;
  }

  const { httpAgent, httpsAgent } = createSSRFSafeAgents(allowedAddresses);
  config.httpAgent = httpAgent;
  config.httpsAgent = httpsAgent;
  return config;
}

/**
 * Routes an axios request to a checked address, through the configured proxy when there is one.
 * The proxy receives the approved address rather than a name it would resolve itself.
 */
export function applySSRFSafeTransport(
  config: AxiosRequestConfig,
  url: string,
  allowedAddresses?: string[] | null,
): AxiosRequestConfig {
  const proxy = getProxyUrlForUrl(url);
  config.proxy = false;
  if (proxy) {
    config.httpAgent = config.httpsAgent = createSSRFSafeNodeProxyAgent(proxy, allowedAddresses);
  }
  return applySSRFSafeAgentIfDirect(config, url, allowedAddresses);
}

/**
 * Fetch options for a destination the operator did not configure: the address is checked when the
 * connection opens, behind a proxy too, and a redirect is refused. Reject a literal private
 * address first (`validateEndpointURL`), because a direct connection looks nothing up for one.
 */
export function createSSRFSafeFetchOptions(
  url: string,
  allowedAddresses?: string[] | null,
): { dispatcher: Dispatcher; redirect: 'error' } {
  const { protocol, port } = new URL(url);
  const proxy = getProxyUrlForUrl(url);
  const dispatcher = proxy
    ? createSSRFSafeProxyAgent(proxy, allowedAddresses)
    : new Agent({
        connect: createSSRFSafeUndiciConnect(
          allowedAddresses,
          port || (protocol === 'https:' ? '443' : '80'),
        ),
      });
  return { dispatcher, redirect: 'error' };
}
