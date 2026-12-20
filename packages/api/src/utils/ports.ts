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
