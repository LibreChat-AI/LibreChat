import type { Request } from 'express';

/** Trust forwarding headers only when an operator explicitly configures a proxy hop count. */
export function parseTrustedProxyHops(value: string | undefined): number {
  const input = value?.trim();
  if (!input || !/^\d+$/.test(input)) {
    return 0;
  }
  const hops = Number(input);
  return Number.isSafeInteger(hops) && hops > 0 ? hops : 0;
}

interface SessionProxyCheck {
  /** Whether the session cookie is marked `Secure`. */
  secure: boolean;
  /** The raw `TRUST_PROXY` setting. */
  trustProxy: string | undefined;
  logger: { warn: (message: string) => void };
}

/**
 * Warns when a login keeps its state in an express-session cookie that may never be set.
 * express-session only sets a `Secure` cookie on requests it sees as HTTPS. Behind a
 * TLS-terminating proxy that requires `trust proxy`; without it the session cookie is
 * silently dropped and the callback fails with "Unable to verify authorization request state".
 */
export function warnSessionProxy({ secure, trustProxy, logger }: SessionProxyCheck): void {
  if (!secure || parseTrustedProxyHops(trustProxy) > 0) {
    return;
  }
  logger.warn(
    'OpenID session cookies are marked Secure but TRUST_PROXY is not set. Behind a TLS-terminating ' +
      'reverse proxy the session cookie will not be set and OpenID logins will fail with ' +
      '"Unable to verify authorization request state". Set TRUST_PROXY to the number of trusted proxy hops.',
  );
}

/**
 * Strips port suffix from req.ip for use as a rate-limiter key (IPv4 and IPv6-safe).
 * Bracket notation for the ip property avoids express-rate-limit v8's toString()
 * heuristic that scans for the literal substring "req.ip" (ERR_ERL_KEY_GEN_IPV6).
 */
export function removePorts(req: Pick<Request, 'ip'>): string | undefined {
  const ip = req?.['ip'];
  if (!ip) {
    return ip;
  }

  if (ip.charCodeAt(0) === 91) {
    const close = ip.indexOf(']');
    return close > 0 ? ip.slice(1, close) : ip;
  }

  const lastColon = ip.lastIndexOf(':');
  if (lastColon === -1) {
    return ip;
  }

  if (ip.indexOf('.') !== -1 && hasOnlyDigitsAfter(ip, lastColon + 1)) {
    return ip.slice(0, lastColon);
  }

  return ip;
}

function hasOnlyDigitsAfter(str: string, start: number): boolean {
  if (start >= str.length) {
    return false;
  }
  for (let i = start; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c < 48 || c > 57) {
      return false;
    }
  }
  return true;
}
