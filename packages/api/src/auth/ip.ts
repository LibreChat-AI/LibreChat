/**
 * IPv4/IPv6 private-range detection.
 *
 * Lifted out of `domain.ts` so leaf modules like `allowedAddresses.ts` can
 * depend on `isPrivateIP` without forming a cycle (`domain` re-exports the
 * `isPrivateIP` symbol below for backward compatibility with existing
 * callers, but this is the canonical location).
 *
 * Coverage:
 *  - IPv4: 0.0.0.0/8, 10/8, 100.64/10 (CGNAT), 127/8, 169.254/16,
 *    172.16/12, 192.0.0/24 (RFC 5736), 192.168/16, 198.18/15 (benchmarking),
 *    224/3 (multicast/reserved), and 168.63.129.16 (Azure platform services).
 *  - IPv6: ::1, ::, fc00::/7 (unique-local), fe80::/10 (link-local),
 *    fec0::/10 (site-local), ff00::/8 (multicast).
 *  - 4-in-6 mappings: IPv4-mapped (::ffff:0:0/96), compatible (::/96), and
 *    translated (::ffff:0:0:0/96), in dotted or hex form.
 *  - Embedded private IPv4 in 6to4 (2002::/16), NAT64 (64:ff9b::/96), and
 *    Teredo (2001::/32), and ISATAP addresses.
 *  - Local-use IPv4/IPv6 translation prefix (64:ff9b:1::/48).
 */

/** Checks if IPv4 octets fall within private, reserved, or non-routable ranges */
export function isPrivateIPv4(a: number, b: number, c: number, d: number): boolean {
  if (a === 0) {
    return true;
  }
  if (a === 10) {
    return true;
  }
  if (a === 127) {
    return true;
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return true;
  }
  if (a === 169 && b === 254) {
    return true;
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  }
  if (a === 192 && b === 168) {
    return true;
  }
  if (a === 192 && b === 0 && c === 0) {
    return true;
  }
  if (a === 198 && (b === 18 || b === 19)) {
    return true;
  }
  // One public-looking address that Azure routes to the host platform from every VM.
  if (a === 168 && b === 63 && c === 129 && d === 16) {
    return true;
  }
  if (a >= 224) {
    return true;
  }
  return false;
}

/** Checks if a pre-normalized (lowercase, bracket-stripped) IPv6 address falls within fc00::/7 */
function isIPv6UniqueLocal(ipv6: string): boolean {
  // A hostname such as fdstatmcp.firstdata.io shares the prefix but is not an address
  if (!ipv6.includes(':')) {
    return false;
  }
  return ipv6.startsWith('fc') || ipv6.startsWith('fd');
}

/** Checks a pre-normalized IPv6 address against fe80::/10, fec0::/10 and ff00::/8 */
function isIPv6LocalScope(ipv6: string): boolean {
  if (!ipv6.includes(':')) {
    return false;
  }
  const firstHextet = ipv6.split(':', 1)[0];
  if (!firstHextet || !/^[0-9a-f]{1,4}$/.test(firstHextet)) {
    return false;
  }
  const hextet = parseInt(firstHextet, 16);
  // /10 mask (0xffc0) preserves top 10 bits: fe80 = 1111_1110_10xx_xxxx
  const scope = hextet & 0xffc0;
  return scope === 0xfe80 || scope === 0xfec0 || (hextet & 0xff00) === 0xff00;
}

/** Classifies transition addresses using the word positions of a URL-normalized IPv6 literal. */
function isPrivateTransition(ipv6: string): boolean {
  const [prefix, suffix] = ipv6.split('::');
  const left = prefix ? prefix.split(':') : [];
  const right = suffix ? suffix.split(':') : [];
  const words = [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right];
  const [first, second, third, fourth, fifth, sixth, high, low] = words.map((word) =>
    Number.parseInt(word, 16),
  );

  // RFC 5214 allows both settings of the interface identifier's universal/local bit.
  if (
    (fifth === 0 || fifth === 0x0200) &&
    sixth === 0x5efe &&
    isPrivateIPv4(high >> 8, high & 0xff, low >> 8, low & 0xff)
  ) {
    return true;
  }
  if (first === 0x2002) {
    return isPrivateIPv4(second >> 8, second & 0xff, third >> 8, third & 0xff);
  }
  if (first === 0x64 && second === 0xff9b) {
    if (third === 1) {
      // RFC 8215 reserves the entire /48 for local translation using variable prefix lengths.
      return true;
    }
    if (third === 0 && fourth === 0 && fifth === 0 && sixth === 0) {
      return isPrivateIPv4(high >> 8, high & 0xff, low >> 8, low & 0xff);
    }
  }
  if (first === 0x2001 && second === 0) {
    // RFC 4380 complements the client's embedded IPv4 address.
    return isPrivateIPv4((~high >> 8) & 0xff, ~high & 0xff, (~low >> 8) & 0xff, ~low & 0xff);
  }
  return false;
}

/**
 * Checks if an IP address belongs to a private, reserved, or link-local range.
 * Handles IPv4, IPv6, and IPv4-embedded IPv6 addresses.
 */
export function isPrivateIP(ip: string): boolean {
  let normalized = ip
    .toLowerCase()
    .trim()
    .replace(/^\[|\]$/g, '');

  const mappedMatch = normalized.match(
    /^::ffff:(?:0:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/,
  );
  if (mappedMatch) {
    const [, a, b, c, d] = mappedMatch.map(Number);
    return isPrivateIPv4(a, b, c, d);
  }

  // DNS can return expanded or dotted-tail IPv6 instead of URL-normalized hosts.
  if (normalized.includes(':')) {
    try {
      // A zone ID selects an interface; classify the address independently of it.
      const zoneIndex = normalized.indexOf('%');
      const address = zoneIndex === -1 ? normalized : normalized.slice(0, zoneIndex);
      normalized = new URL(`http://[${address}]/`).hostname.slice(1, -1);
    } catch {
      return false;
    }
  }

  // IPv4-compatible, mapped, and RFC 2765 translated forms share the low 32 bits.
  const hexMappedMatch = normalized.match(/^(?:::ffff:(?:0:)?|::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hexMappedMatch) {
    const hi = parseInt(hexMappedMatch[1], 16);
    const lo = parseInt(hexMappedMatch[2], 16);
    return isPrivateIPv4((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);
  }

  const ipv4Match = normalized.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [, a, b, c, d] = ipv4Match.map(Number);
    return isPrivateIPv4(a, b, c, d);
  }

  if (
    normalized === '::1' ||
    normalized === '::' ||
    isIPv6UniqueLocal(normalized) ||
    isIPv6LocalScope(normalized)
  ) {
    return true;
  }

  return normalized.includes(':') && isPrivateTransition(normalized);
}
