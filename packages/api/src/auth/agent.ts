import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { checkServerIdentity } from 'node:tls';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { Agent, Pool, ProxyAgent, buildConnector, fetch as undiciFetch } from 'undici';
import type { AxiosRequestConfig } from 'axios';
import type { LookupFunction } from 'node:net';
import type { Dispatcher } from 'undici';
import type { DispatcherTimeoutOptions } from '~/utils/proxy';
import {
  normalizePort,
  normalizeAllowedAddressesSet,
  isAddressInAllowedSet,
} from './allowedAddresses';
import {
  isSocksProxy,
  assertProxyUrl,
  markAddressChecked,
  SOCKS_ADDRESS_CHECK,
} from '~/utils/socks';
import { getProxyUrlForUrl, getTunnelHeadersTimeout } from '~/utils/proxy';
import { isPrivateIP } from './ip';

type LookupResult = string | dns.LookupAddress[];

/** Callers may show the message to a user, so the address is kept apart from it, for logs. */
function createSSRFLookupError(hostname: string, address: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`SSRF protection: ${hostname} resolved to a blocked address`), {
    code: 'ESSRF',
    address,
  });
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
  markAddressChecked(agent);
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

const dnsFailures = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'EAI_FAIL',
  'ENODATA',
  'ETIMEOUT',
  'ETIMEDOUT',
]);

/**
 * The addresses a proxy may be asked to tunnel to. A name only the proxy can resolve is passed to
 * it as is when the operator exempted that name and port, whose answer is trusted either way, or
 * when the caller lets the proxy resolve (`allowProxyDns`). A blocked answer (ESSRF) is final.
 */
function lookupProxyTarget(
  hostname: string,
  port: unknown,
  allowedAddresses: string[] | null | undefined,
  onBlocked?: BlockedDestinationHandler,
  allowProxyDns = false,
): Promise<LookupResult> {
  const lookup = buildSSRFSafeLookup(allowedAddresses, normalizePort(port));
  return new Promise<LookupResult>((resolve, reject) => {
    lookup(hostname, { all: true }, (error, result) => {
      if (!error) {
        resolve(result);
        return;
      }
      const unresolved = !isIP(hostname) && dnsFailures.has(error.code ?? '');
      const delegated =
        allowProxyDns ||
        isAddressInAllowedSet(
          hostname,
          normalizeAllowedAddressesSet(allowedAddresses),
          normalizePort(port),
        );
      if (unresolved && delegated) {
        resolve(hostname);
        return;
      }
      if (unresolved || error.code === 'ESSRF') {
        onBlocked?.(hostname, normalizePort(port), unresolved ? 'unresolved' : 'private');
      }
      reject(error);
    });
  });
}

/** How a destination looks before anything connects to it; `null` when nothing speaks against it. */
export function probeDestination(
  host: string,
  port: string,
  allowedAddresses?: string[] | null,
): Promise<BlockedDestinationReason | null> {
  return new Promise((resolve) => {
    void lookupProxyTarget(host, port, allowedAddresses, (_host, _port, reason) =>
      resolve(reason),
    ).then(
      () => resolve(null),
      () => resolve(null),
    );
  });
}

/** Why the guard refused a destination: it is private, or the proxy would resolve it unchecked. */
export type BlockedDestinationReason = 'private' | 'unresolved';

/** Told of each destination the guard refuses, so its owner can report it; the request still fails. */
export type BlockedDestinationHandler = (
  host: string,
  port: string,
  reason: BlockedDestinationReason,
) => void;

/**
 * An undici dispatcher that checks every connection it opens, IP-literal hosts included, on the
 * port the connection uses. Node resolves nothing for a literal, so
 * {@link createSSRFSafeUndiciConnect} alone never sees one.
 */
export function createSSRFSafeDispatcher(
  allowedAddresses: string[] | null | undefined,
  timeouts: DispatcherTimeoutOptions = {},
  onBlocked?: BlockedDestinationHandler,
): Agent {
  const connectors = new Map<string, ReturnType<typeof buildConnector>>();
  return new Agent({
    ...timeouts,
    connect: (options, callback) => {
      const host = options.hostname.replace(/^\[|\]$/g, '');
      const port = normalizePort(options.port || (options.protocol === 'https:' ? '443' : '80'));
      const reject = (error: Error) => {
        if ((error as NodeJS.ErrnoException).code === 'ESSRF') {
          onBlocked?.(host, port, 'private');
        }
        callback(error, null);
      };
      try {
        assertLiteralHostAllowed({ host, port }, allowedAddresses);
      } catch (error) {
        reject(error as Error);
        return;
      }
      let connector = connectors.get(port);
      if (!connector) {
        connector = buildConnector(createSSRFSafeUndiciConnect(allowedAddresses, port));
        connectors.set(port, connector);
      }
      connector(options, (...[error, socket]) => {
        if (error) reject(error);
        else callback(null, socket);
      });
    },
  });
}

/** What a caller may set on the proxy agent besides timeouts: the proxy's own connection and reuse. */
type ProxyAgentOptions = DispatcherTimeoutOptions &
  Pick<ProxyAgent.Options, 'proxyTls' | 'keepAliveTimeout' | 'keepAliveMaxTimeout'>;

/** Resolve the actual CONNECT destination locally. The proxy receives only the
 * approved address; Undici still verifies TLS against the original hostname. */
export function createSSRFSafeProxyAgent(
  proxy: string,
  allowedAddresses: string[] | null | undefined,
  timeouts: ProxyAgentOptions = {},
  requestSignal?: AbortSignal | null,
  onBlocked?: BlockedDestinationHandler,
): ProxyAgent {
  if (isSocksProxy(proxy)) {
    throw new Error(SOCKS_ADDRESS_CHECK);
  }
  assertProxyUrl(proxy);
  const { protocol } = new URL(proxy);
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw new Error('DNS-guarded endpoints require an HTTP or HTTPS proxy');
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
            const addresses = await lookupProxyTarget(hostname, port, allowedAddresses, onBlocked);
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

type UndiciFetch = typeof undiciFetch;

/**
 * A fetch that sends each request through `proxy` to an address checked here
 * ({@link createSSRFSafeProxyAgent}) and never follows a redirect. `target` replaces the URL of
 * every request, for a caller whose client may only use one exact URL.
 */
export function createSSRFSafeProxyFetch({
  proxy,
  target,
  timeouts,
  onBlocked,
  allowedAddresses,
}: {
  proxy: string;
  target?: () => string | undefined;
  timeouts?: DispatcherTimeoutOptions;
  onBlocked?: BlockedDestinationHandler;
  allowedAddresses?: string[] | null;
}): UndiciFetch {
  return async (input, init) => {
    const signal =
      init?.signal ?? (typeof input === 'object' && 'signal' in input ? input.signal : undefined);
    const dispatcher = createSSRFSafeProxyAgent(
      proxy,
      allowedAddresses,
      timeouts,
      signal,
      onBlocked,
    );
    try {
      return await undiciFetch(target?.() ?? input, { ...init, dispatcher, redirect: 'error' });
    } finally {
      // Closing an Undici dispatcher waits for the response body to finish.
      void dispatcher.close().catch(() => dispatcher.destroy());
    }
  };
}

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
  assertProxyUrl(proxy);
  return new (class extends HttpsProxyAgent<string> {
    override async connect(...[request, options]: Parameters<HttpsProxyAgent<string>['connect']>) {
      const hostname = options.host?.replace(/^\[|\]$/g, '');
      if (!hostname) throw new Error('Missing proxy tunnel destination');
      const addresses = await lookupProxyTarget(
        hostname,
        options.port,
        allowedAddresses,
        (_host, _port, reason) => {
          if (reason === 'unresolved') {
            onUnresolved?.(
              `${options.secureEndpoint ? 'https' : 'http'}://${hostname}:${options.port}`,
            );
          }
        },
        allowProxyDns,
      );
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
          const socket = await super
            .connect(request, { ...options, ...tlsOptions, host: target })
            .catch((error: Error) => {
              /** A SOCKS URL whose port also speaks HTTP still works, so it is asked first. */
              if (!isSocksProxy(proxy)) throw error;
              throw new Error(`${SOCKS_ADDRESS_CHECK} (${error.message})`, { cause: error });
            });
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
 * Fetch options for a destination the operator did not configure: the address is checked when the
 * connection opens, behind a proxy too, and a redirect is refused.
 */
export function createSSRFSafeFetchOptions(
  url: string,
  allowedAddresses?: string[] | null,
): { dispatcher: Dispatcher; redirect: 'error' } {
  const proxy = getProxyUrlForUrl(url);
  const dispatcher = proxy
    ? createSSRFSafeProxyAgent(proxy, allowedAddresses)
    : createSSRFSafeDispatcher(allowedAddresses);
  return { dispatcher, redirect: 'error' };
}
