import { logger } from '@librechat/data-schemas';
import type { MCPOptions } from 'librechat-data-provider';
import type { IssuerPolicy, OAuthMetadata, RecordedIssuer } from './types';

/**
 * The policy by who set the server up, which the registry records as `source`. Only an operator or
 * an admin vouches for a provider, so any other origin, or none, counts as added by a person.
 */
export function getIssuerPolicy({
  source,
  protocol,
  oauth,
}: Pick<MCPOptions, 'protocol' | 'oauth'> & { source?: string }): IssuerPolicy {
  const isVouchedFor = source === 'yaml' || source === 'config';
  if (protocol === 'auto' && !(isVouchedFor && oauth?.skip_issuer_check === true)) return 'strict';
  return isVouchedFor ? 'warn' : 'evidence';
}

/** Reads the metadata that an issuer publishes; undefined if there is none to be had. */
export type ReadIssuer = (issuer: string) => Promise<OAuthMetadata | undefined>;

/** How a sign-in that LibreChat stopped, because its provider could not be confirmed, is recorded. */
export const ISSUER_MISMATCH = 'issuer_mismatch';

/** The provider of a sign-in could not be confirmed. It carries nothing that the provider sent. */
export class IssuerError extends Error {
  readonly code = ISSUER_MISMATCH;
  constructor(serverName: string) {
    super(`The sign-in provider of MCP server "${serverName}" could not be confirmed.`);
    this.name = 'IssuerError';
  }
}

const OTHER_METADATA = "The sign-in provider's metadata names another issuer.";
const NOT_NAMED = 'The sign-in provider did not name itself, although it says that it does.';
const UNKNOWN_ISSUER = 'The sign-in was answered by an issuer that could not be confirmed.';
const OTHER_TOKEN_ADDRESS = 'The sign-in was answered by an issuer with another token address.';

const parse = (address: string | undefined): URL | undefined =>
  address != null && URL.canParse(address) ? new URL(address) : undefined;

const isSame = (left: string | undefined, right: string | undefined): boolean => {
  const url = parse(left);
  return url != null && url.href === parse(right)?.href;
};

/** Addresses without a host, such as `data:`, have no origin to share. */
const sharesOrigin = (left: string | undefined, right: string | undefined): boolean => {
  const url = parse(left);
  return url != null && url.host !== '' && url.origin === parse(right)?.origin;
};

/** Whether an issuer's own metadata says that codes belong somewhere else. */
const listsAnother = (published: OAuthMetadata | undefined, token: string | undefined): boolean =>
  published?.token_endpoint != null && !isSame(published.token_endpoint, token);

const trim = (address: string): string => address.replace(/\/+$/, '');

/** Whether metadata names the address that it was read from, or the root of it. */
function namesItself(issuer: string | undefined, address: URL): boolean {
  if (issuer == null) return true;
  const name = trim(issuer);
  return name === trim(address.href) || name === address.origin;
}

/** For whoever reads the log, since the person who signs in cannot change it. */
const WAY_OUT =
  'If you trust this provider, set `oauth.skip_issuer_check: true` for the server in librechat.yaml or the admin configuration.';

function warn(serverName: string, what: string): void {
  logger.warn(`[MCPOAuth] ${what} The sign-in goes on.`, { serverName });
}

function refuse(serverName: string, what: string): IssuerError {
  logger.warn(`[MCPOAuth] ${what} The sign-in is refused. ${WAY_OUT}`, { serverName });
  return new IssuerError(serverName);
}

/** Logs metadata that names another issuer, where nothing is refused for it. */
export function noteIssuer(issuer: string | undefined, address: URL, serverName: string): void {
  if (namesItself(issuer, address)) return;
  warn(serverName, OTHER_METADATA);
}

/**
 * Checks metadata that names another issuer than the address it was read from. A provider with one
 * address for many tenants and a gateway in front of a provider do that too, so it is confirmed by
 * where the person and the code would be sent.
 */
export async function confirmMetadata({
  metadata,
  address,
  policy,
  serverName,
  read,
}: {
  metadata: OAuthMetadata;
  address: URL;
  policy: IssuerPolicy;
  serverName: string;
  read: ReadIssuer;
}): Promise<void> {
  const { issuer, authorization_endpoint: page, token_endpoint: token } = metadata;
  if (policy === 'warn') {
    noteIssuer(issuer, address, serverName);
    return;
  }
  if (issuer == null || namesItself(issuer, address)) return;
  if (sharesOrigin(page, token)) return;
  const published = await read(issuer);
  if (isSame(published?.authorization_endpoint, page) && isSame(published?.token_endpoint, token)) {
    return;
  }
  if (policy === 'strict' || listsAnother(published, token)) {
    throw refuse(serverName, OTHER_METADATA);
  }
  warn(serverName, OTHER_METADATA);
}

/**
 * Checks the issuer that came back with the code, before the code is sent anywhere. If it is not
 * the recorded one, what counts is whether the code goes to an address of that issuer.
 */
export async function confirmCallback({
  iss,
  issuer,
  metadata,
  serverName,
  read,
}: {
  iss: string | undefined;
  issuer: RecordedIssuer | undefined;
  metadata: OAuthMetadata;
  serverName: string;
  read: ReadIssuer;
}): Promise<void> {
  if (!issuer || iss === issuer.name) return;
  const { authorization_endpoint: page, token_endpoint: token } = metadata;
  if (iss === undefined) {
    if (!issuer.announced) return;
    if (issuer.policy === 'strict') throw refuse(serverName, NOT_NAMED);
    warn(serverName, NOT_NAMED);
    return;
  }
  if (sharesOrigin(iss, token)) return;
  const published = sharesOrigin(iss, page) ? await read(iss) : undefined;
  if (published && isSame(published.token_endpoint, token)) return;
  const isAnother = listsAnother(published, token);
  const what = isAnother ? OTHER_TOKEN_ADDRESS : UNKNOWN_ISSUER;
  if (issuer.policy === 'strict' || (issuer.policy === 'evidence' && isAnother)) {
    throw refuse(serverName, what);
  }
  warn(serverName, what);
}
