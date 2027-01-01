import axios from 'axios';
import { Buffer } from 'buffer';
import { getProxyForUrl } from 'proxy-from-env';
import { logger } from '@librechat/data-schemas';
import type {
  AxiosInstance,
  AxiosProxyConfig,
  AxiosError,
  InternalAxiosRequestConfig,
} from 'axios';
import { isAddressCheckedAgent, assertProxyUrl, isSocksProxy, SOCKS_ADDRESS_CHECK } from './socks';
import { isClientDisconnect, isPrefetchCancel } from './streams';
import { getTunnelAgent, isExcludedAddress } from './proxy';
import { getOutboundTimeout } from './timeouts';
import { isOwnedAbortError } from './errors';

/** The proxy axios would take from the environment, unless `NO_PROXY` covers the target for it. */
function getStandardProxy(url: string): string | undefined {
  const proxy = getProxyForUrl(url);
  /** Axios parses this value itself, so a wrong one is reported here first. */
  if (proxy) assertProxyUrl(proxy);
  const noProxy = process.env.no_proxy || process.env.NO_PROXY;
  return isExcludedAddress(url, noProxy) ? undefined : proxy;
}

/**
 * Axios speaks HTTP to whatever proxy the environment names, and with a SOCKS one a request fails
 * with an unrelated error or never ends, past its own `timeout`. A request that chose no proxy of
 * its own goes through the SOCKS tunnel instead, unless its agents check the address, which the
 * tunnel would replace: that one is refused. Every other request is left as it is.
 */
export function installSocksProxySupport(
  instance: AxiosInstance,
  resolveProxy: (url: string) => string | undefined = getStandardProxy,
): void {
  instance.interceptors.request.use((config: InternalAxiosRequestConfig) => {
    if (config.proxy != null || config.socketPath != null) return config;

    const proxy = resolveProxy(instance.getUri(config));
    if (!proxy || !isSocksProxy(proxy)) return config;

    if (isAddressCheckedAgent(config.httpAgent) || isAddressCheckedAgent(config.httpsAgent)) {
      throw new Error(SOCKS_ADDRESS_CHECK);
    }
    config.httpAgent = config.httpsAgent = getTunnelAgent(proxy, config.httpsAgent);
    config.proxy = false;
    return config;
  });
}

function hasStandardProxy(): boolean {
  return ['http_proxy', 'https_proxy', 'all_proxy'].some((name) =>
    Boolean(process.env[name] || process.env[name.toUpperCase()]),
  );
}

/**
 * Render `error.response.data` as a small, log-safe value. Axios surfaces
 * the response body in whichever native shape the request asked for, so
 * `responseType: 'arraybuffer'` yields a `Buffer` (raw bytes — JSON-
 * serializes as `{type: 'Buffer', data: [123, 34, ...]}`, ~4 chars per
 * byte) and `responseType: 'stream'` yields a `Readable` (whose internal
 * state JSON-serializes the full readableState ring buffer + socket
 * fields, easily megabytes per error). Both are useless for diagnostics
 * and drown the log line. Decode small buffers as UTF-8 (truncated) and
 * stub streams entirely.
 */
const renderResponseData = (data: unknown): unknown => {
  if (data == null) return data;
  if (Buffer.isBuffer(data)) {
    const MAX = 2048;
    const text = data.subarray(0, MAX).toString('utf8');
    return data.length > MAX ? `${text}…[+${data.length - MAX} bytes]` : text;
  }
  // Readable streams (responseType: 'stream') and other piped sources.
  if (
    typeof data === 'object' &&
    data !== null &&
    typeof (data as { pipe?: unknown }).pipe === 'function'
  ) {
    return '[stream]';
  }
  return data;
};

/**
 * Logs Axios errors based on the error object and a custom message.
 * @param options - The options object.
 * @param options.message - The custom message to be logged.
 * @param options.error - The Axios error object.
 * @returns The log message.
 */
export const logAxiosError = ({
  message,
  error,
  signal,
}: {
  message: string;
  error: AxiosError | Error | unknown;
  /** The run's own signal: a request that it ended is not a failure. */
  signal?: AbortSignal;
}): string => {
  if (isOwnedAbortError(error, signal)) {
    const logMessage = `${message} Stopped`;
    logger.debug(logMessage);
    return logMessage;
  }
  if (isClientDisconnect(error)) {
    const logMessage = `${message} Client disconnected`;
    logger.debug(logMessage);
    return logMessage;
  }
  if (isPrefetchCancel(error)) {
    const logMessage = `${message} Prefetch canceled`;
    logger.debug(logMessage);
    return logMessage;
  }
  let logMessage = message;
  try {
    const timeout = getOutboundTimeout(error);
    if (timeout) {
      logMessage = `${message} ${timeout.message}`;
      logger.warn(logMessage);
      return logMessage;
    }
    const stack =
      error != null
        ? (error as Error | AxiosError)?.stack || 'No stack trace available'
        : 'No stack trace available';
    const errorMessage =
      error != null
        ? (error as Error | AxiosError)?.message || 'No error message available'
        : 'No error message available';

    if (axios.isAxiosError(error) && error.response && error.response?.status) {
      const { status, headers, data } = error.response;
      logMessage = `${message} The server responded with status ${status}: ${error.message}`;
      logger.error(logMessage, {
        status,
        headers,
        data: renderResponseData(data),
        stack,
      });
    } else if (axios.isAxiosError(error) && error.request) {
      const { method, url } = error.config || {};
      logMessage = `${message} No response received for ${method ? method.toUpperCase() : ''} ${url || ''}: ${error.message}`;
      logger.error(logMessage, {
        requestInfo: { method, url },
        stack,
      });
    } else if (errorMessage?.includes("Cannot read properties of undefined (reading 'status')")) {
      logMessage = `${message} It appears the request timed out or was unsuccessful: ${errorMessage}`;
      logger.error(logMessage, { stack });
    } else {
      logMessage = `${message} An error occurred while setting up the request: ${errorMessage}`;
      logger.error(logMessage, { stack });
    }
  } catch (err: unknown) {
    logMessage = `Error in logAxiosError: ${(err as Error).message}`;
    logger.error(logMessage, { stack: (err as Error).stack || 'No stack trace available' });
  }
  return logMessage;
};

/** Adds upload context without discarding the Axios response metadata used by
 * Code API recovery. Transport-specific branching remains in this typed module. */
export function wrapCodeApiUploadError(error: unknown, message: string): Error {
  const wrapped = new Error(logAxiosError({ message, error }), { cause: error });
  if (axios.isAxiosError(error)) {
    Object.assign(wrapped, {
      isAxiosError: true,
      response: error.response,
    });
  }
  return wrapped;
}

/**
 * Creates and configures an Axios instance with optional proxy settings.

 * @returns A configured Axios instance
 * @throws If there's an issue creating the Axios instance or parsing the proxy URL
 */
export function createAxiosInstance(): AxiosInstance {
  const instance = axios.create();

  const own = process.env.proxy;
  if (own && !URL.canParse(own)) {
    throw new Error('Invalid proxy URL in the proxy variable');
  }
  if (isSocksProxy(own)) {
    /* As with an HTTP `proxy`, which axios applies to every request whatever `NO_PROXY` says. */
    installSocksProxySupport(instance, () => own);
    return instance;
  }

  if (hasStandardProxy()) {
    installSocksProxySupport(instance);
  }

  if (own) {
    const url = new URL(own);

    const proxyConfig: Partial<AxiosProxyConfig> = {
      host: url.hostname.replace(/^\[|\]$/g, ''),
      protocol: url.protocol.replace(':', ''),
    };

    if (url.port) {
      proxyConfig.port = parseInt(url.port, 10);
    }

    instance.defaults.proxy = proxyConfig as AxiosProxyConfig;
  }

  return instance;
}
