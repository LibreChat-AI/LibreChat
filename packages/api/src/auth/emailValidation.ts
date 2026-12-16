import path from 'node:path';
import { domainToASCII } from 'node:url';
import { readFile } from 'node:fs/promises';
import { Resolver } from 'node:dns/promises';
import { logger } from '@librechat/data-schemas';
import type { TCustomConfig } from 'librechat-data-provider';

type RegistrationConfig = NonNullable<TCustomConfig['registration']>;

/** The part of `registration` that screens the address of a new account or an email change. */
export type EmailScreeningConfig = Pick<RegistrationConfig, 'blockedDomains' | 'emailValidation'>;

/** Why an address was refused: `blocked` by `blockedDomains`, `disposable` by the list file, or
 * `undeliverable` because its domain has no mail server. */
export type EmailRejection = 'blocked' | 'disposable' | 'undeliverable';

export type MxResolver = Pick<Resolver, 'resolveMx' | 'resolve4' | 'resolve6' | 'cancel'>;

export type DisposableDomainList = {
  domains: ReadonlySet<string>;
  dropped: number;
  error?: Error;
};

export const MX_LOOKUP_TIMEOUT_MS = 5_000;

/** `blocked` is answered by each flow's existing domain message. */
export const EMAIL_REJECTION_MESSAGES: Readonly<
  Record<Exclude<EmailRejection, 'blocked'>, string>
> = {
  disposable: 'Disposable email addresses cannot be used. Please use a permanent email address.',
  undeliverable:
    'The email address provided cannot receive email. Please check it or use a different email address.',
};

/** Mainstream mailbox providers a list line can never refuse: one bad entry would otherwise turn
 * away a large share of legitimate sign-ups. */
const PROTECTED_PROVIDERS: ReadonlySet<string> = new Set([
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'yahoo.com',
  'ymail.com',
  'rocketmail.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'aol.com',
  'protonmail.com',
  'proton.me',
  'gmx.com',
  'gmx.net',
  'mail.com',
  'zoho.com',
  'yandex.com',
  'yandex.ru',
  'mail.ru',
  'qq.com',
  '163.com',
  '126.com',
  'sina.com',
  'naver.com',
  'hey.com',
  'fastmail.com',
]);

/** Registration suffixes shared by a whole country's domains, which a list line can never refuse.
 * A small set that closes the catastrophic cases, not a public suffix implementation. */
const MULTI_PART_PUBLIC_SUFFIXES: ReadonlySet<string> = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'com.au',
  'net.au',
  'co.jp',
  'co.nz',
  'co.za',
  'com.br',
  'com.mx',
  'co.in',
]);

/** c-ares reports the RFC 7505 null MX target `.` as an empty string. */
const NULL_MX_EXCHANGES: ReadonlySet<string> = new Set(['', '.']);

const MAX_DOMAIN_LENGTH = 253;

const disposableLists = new Map<string, Promise<DisposableDomainList>>();
let reportedMissingListFile = false;

/**
 * The lowercase ASCII (punycode) form of a domain, or of the part after the last `@` of an
 * address, so mixed case, IDN and a trailing dot all compare equal. A leading `*.` is dropped.
 * Returns `null` for anything that is not a usable domain.
 */
export function normalizeEmailDomain(input: string | null | undefined): string | null {
  if (typeof input !== 'string') {
    return null;
  }
  const domain = input
    .slice(input.lastIndexOf('@') + 1)
    .trim()
    .toLowerCase()
    .replace(/^\*\./, '')
    .replace(/\.+$/, '');
  if (!domain) {
    return null;
  }
  const ascii = domainToASCII(domain);
  if (!ascii || ascii.length > MAX_DOMAIN_LENGTH || ascii.split('.').some((label) => !label)) {
    return null;
  }
  return ascii;
}

/** `a.b.example.com` → `a.b.example.com`, `b.example.com`, `example.com`, `com`. */
function domainCandidates(domain: string): string[] {
  const labels = domain.split('.');
  return labels.map((_, index) => labels.slice(index).join('.'));
}

/**
 * Whether `domain` or one of its parent domains is in `entries`. Matching is per label, so
 * `tempmail.com` matches `x.tempmail.com` but not `nottempmail.com`; `*.example.com` and
 * `example.com` are the same entry.
 */
export function matchesDomainList(
  domain: string,
  entries?: ReadonlyArray<string | null | undefined> | null,
): boolean {
  if (!entries?.length) {
    return false;
  }
  const normalized = normalizeEmailDomain(domain);
  if (!normalized) {
    return false;
  }
  const listed = new Set<string>();
  for (const entry of entries) {
    const value = normalizeEmailDomain(entry);
    if (value) {
      listed.add(value);
    }
  }
  return domainCandidates(normalized).some((candidate) => listed.has(candidate));
}

/**
 * Reads a newline-delimited domain list. Blank lines and `#` comments are skipped; invalid
 * entries, bare TLDs, mainstream providers and multi-part public suffixes are dropped.
 */
export function parseDisposableDomains(contents: string): {
  domains: Set<string>;
  dropped: number;
} {
  const domains = new Set<string>();
  let dropped = 0;
  let invalid = 0;
  for (const line of contents.split(/\r?\n/)) {
    const entry = line.trim();
    if (!entry || entry.startsWith('#')) {
      continue;
    }
    const domain = normalizeEmailDomain(entry);
    if (!domain || !domain.includes('.')) {
      dropped++;
      invalid++;
      continue;
    }
    if (PROTECTED_PROVIDERS.has(domain) || MULTI_PART_PUBLIC_SUFFIXES.has(domain)) {
      dropped++;
      logger.warn(
        `[emailValidation] Ignored disposable list entry that is never refused: ${domain}`,
      );
      continue;
    }
    domains.add(domain);
  }
  if (invalid > 0) {
    logger.warn(`[emailValidation] Ignored ${invalid} invalid disposable list entries`);
  }
  return { domains, dropped };
}

/**
 * The disposable-domain list at `listFile`, read once per resolved path. Never rejects: a file
 * that cannot be read yields an empty list with `error`, logged once.
 */
export function loadDisposableDomains(listFile: string): Promise<DisposableDomainList> {
  const resolved = path.resolve(listFile);
  let list = disposableLists.get(resolved);
  if (!list) {
    list = readFile(resolved, 'utf8').then(
      (contents) => {
        const { domains, dropped } = parseDisposableDomains(contents);
        logger.info(
          `[emailValidation] Loaded ${domains.size} disposable domains from ${resolved} (${dropped} ignored)`,
        );
        return { domains, dropped };
      },
      (error: unknown) => {
        const failure = error instanceof Error ? error : new Error(String(error));
        logger.error(
          `[emailValidation] Could not read the disposable domain list ${resolved}: ${failure.message}`,
        );
        return { domains: new Set<string>(), dropped: 0, error: failure };
      },
    );
    disposableLists.set(resolved, list);
  }
  return list;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

/** Whether the domain has an A or AAAA record, the implicit MX of RFC 5321 §5.1. */
async function hasAddressRecord(domain: string, resolver: MxResolver): Promise<boolean> {
  const results = await Promise.allSettled([resolver.resolve4(domain), resolver.resolve6(domain)]);
  let missing = true;
  for (const result of results) {
    if (result.status === 'fulfilled') {
      if (result.value.length > 0) {
        return true;
      }
      continue;
    }
    const code = errorCode(result.reason);
    if (code !== 'ENODATA' && code !== 'ENOTFOUND') {
      missing = false;
    }
  }
  if (!missing) {
    throw results.find((result) => result.status === 'rejected')?.reason;
  }
  return false;
}

async function lookupMailServer(domain: string, resolver: MxResolver): Promise<boolean> {
  try {
    const records = await resolver.resolveMx(domain);
    if (records.length > 0) {
      return records.some((record) => !NULL_MX_EXCHANGES.has(record.exchange));
    }
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOTFOUND') {
      return false;
    }
    if (code !== 'ENODATA') {
      throw error;
    }
  }
  return hasAddressRecord(domain, resolver);
}

/**
 * Whether `domain` can receive email: it has an MX record that is not a null MX (RFC 7505), or
 * no MX and an A/AAAA record (RFC 5321). A domain that does not exist cannot. A lookup that
 * times out or fails for any other reason counts as a mail server, so DNS trouble never refuses
 * an address.
 */
export async function hasMailServer(
  domain: string,
  options: { timeoutMs?: number; resolver?: MxResolver } = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? MX_LOOKUP_TIMEOUT_MS;
  const resolver = options.resolver ?? new Resolver({ timeout: timeoutMs, tries: 1 });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
    timer.unref?.();
  });
  try {
    const outcome = await Promise.race([lookupMailServer(domain, resolver), timedOut]);
    if (outcome === 'timeout') {
      resolver.cancel();
      logger.warn(`[emailValidation] Mail server lookup for ${domain} timed out; allowing it`);
      return true;
    }
    return outcome;
  } catch (error) {
    logger.warn(
      `[emailValidation] Mail server lookup for ${domain} failed (${errorCode(error) ?? 'unknown'}); allowing it`,
    );
    return true;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The checks that need no network: `blockedDomains`, then the disposable list when
 * `emailValidation.checkDisposable` is `true`. Resolves `null` when the address may be used.
 */
export async function screenEmailDomain(
  email: string | null | undefined,
  config?: EmailScreeningConfig | null,
): Promise<EmailRejection | null> {
  const domain =
    typeof email === 'string' && email.includes('@') ? normalizeEmailDomain(email) : null;
  if (!domain || !config) {
    return null;
  }
  if (matchesDomainList(domain, config.blockedDomains)) {
    return 'blocked';
  }
  const validation = config.emailValidation;
  if (validation?.checkDisposable !== true) {
    return null;
  }
  const listFile = validation.disposable?.listFile;
  if (!listFile) {
    if (!reportedMissingListFile) {
      reportedMissingListFile = true;
      logger.error(
        '[emailValidation] registration.emailValidation.checkDisposable is on but disposable.listFile is not set; the disposable check is skipped',
      );
    }
    return null;
  }
  if (matchesDomainList(domain, validation.disposable?.allowed)) {
    return null;
  }
  const { domains } = await loadDisposableDomains(listFile);
  return domainCandidates(domain).some((candidate) => domains.has(candidate)) ? 'disposable' : null;
}

/** {@link screenEmailDomain}, then the mail server lookup when `emailValidation.checkMX` is `true`. */
export async function screenEmail(
  email: string | null | undefined,
  config?: EmailScreeningConfig | null,
  options: { resolver?: MxResolver } = {},
): Promise<EmailRejection | null> {
  const rejection = await screenEmailDomain(email, config);
  if (rejection || config?.emailValidation?.checkMX !== true) {
    return rejection;
  }
  const domain = normalizeEmailDomain(email);
  if (!domain) {
    return null;
  }
  return (await hasMailServer(domain, { resolver: options.resolver })) ? null : 'undeliverable';
}

/**
 * Refuses a librechat.yaml whose disposable check cannot work: `checkDisposable` without a
 * `listFile`, or a `listFile` that cannot be read or has no usable entries. Loading it here also
 * means the first sign-up does no file I/O.
 */
export async function checkEmailValidationConfig(
  registration?: EmailScreeningConfig | null,
): Promise<void> {
  const validation = registration?.emailValidation;
  const listFile = validation?.disposable?.listFile;
  if (validation?.checkDisposable === true && !listFile) {
    throw new Error(
      'registration.emailValidation.checkDisposable is enabled but registration.emailValidation.disposable.listFile is not set',
    );
  }
  if (!listFile) {
    return;
  }
  const list = await loadDisposableDomains(listFile);
  if (list.error) {
    throw new Error(
      `registration.emailValidation.disposable.listFile could not be read: ${list.error.message}`,
    );
  }
  if (list.domains.size === 0) {
    throw new Error(
      `registration.emailValidation.disposable.listFile has no usable entries: ${path.resolve(listFile)}`,
    );
  }
}
