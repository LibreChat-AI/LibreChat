/**
 * What the sender of sealed command secrets and the worker have to agree on. It imports nothing but
 * `node:crypto`, so that LibreChat can carry this file as it is.
 */
import {
  createCipheriv,
  createHash,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import type { KeyObject } from 'node:crypto';

/** Values for one command, sealed for one worker process. Code API stores and forwards them unread. */
export interface SealedCommandSecrets {
  version: 1;
  /** One-time x25519 public key of the sender: 32 bytes, base64url. */
  senderKey: string;
  /** 12 bytes, base64url. */
  nonce: string;
  /** Ciphertext and authentication tag, base64url. */
  data: string;
}

/** Longest `data` of {@link SealedCommandSecrets}: 64 KiB of ciphertext. */
export const BRIDGE_COMMAND_SECRETS_MAX_LENGTH = 87_400;

/** A 32-byte x25519 public key in canonical base64url. */
export function isCommandSecretsPublicKey(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value);
}

export function isSealedCommandSecrets(value: unknown): value is SealedCommandSecrets {
  if (typeof value !== 'object' || value === null || Object.keys(value).length !== 4) return false;
  const sealed = value as Record<string, unknown>;
  return (
    sealed.version === 1 &&
    isCommandSecretsPublicKey(sealed.senderKey) &&
    typeof sealed.nonce === 'string' &&
    /^[A-Za-z0-9_-]{16}$/.test(sealed.nonce) &&
    typeof sealed.data === 'string' &&
    sealed.data.length > 22 &&
    sealed.data.length <= BRIDGE_COMMAND_SECRETS_MAX_LENGTH &&
    /^[A-Za-z0-9_-]+$/.test(sealed.data)
  );
}

/** The parts of an `execute_command` request that a sealed form is bound to. */
export interface CommandSecretsRequest {
  workspaceId: string;
  worktree?: string;
  cwd?: string;
  detached?: boolean;
  command: string;
  environmentAction?: { name: string; fingerprint: string };
}

/** One value a command may use: the command sees a placeholder, and only `hosts` receive the value. */
export interface CommandSecret {
  /** Environment variable that holds the placeholder. */
  name: string;
  value: string;
  /** Exact host names that receive the value, in request headers. */
  hosts: string[];
}

export const COMMAND_SECRETS_MAX_COUNT = 20;
export const COMMAND_SECRET_MAX_HOSTS = 10;
/** A shorter value could not be told apart from ordinary output when it is redacted. */
export const COMMAND_SECRET_MIN_LENGTH = 8;
export const COMMAND_SECRET_MAX_LENGTH = 8 * 1024;
export const COMMAND_SECRETS_MAX_LIFETIME_MS = 24 * 60 * 60 * 1000;

const KEY_CONTEXT = 'librechat-code command secrets v1';
/** DER prefix of an x25519 public key; the 32 raw bytes follow. */
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

const NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
/** Variables the worker, its sandbox or the program loader set or act on. */
const RESERVED_NAMES = new Set([
  'BASH_ENV', 'CDPATH', 'ENV', 'HOME', 'IFS', 'LANG', 'LANGUAGE', 'LOGNAME', 'OLDPWD', 'PATH', 'PS4', 'PWD', 'SHELL',
  'SHELLOPTS', 'BASHOPTS', 'TEMP', 'TERM', 'TMP', 'TMPDIR', 'USER',
  'CLASSPATH', 'JAVA_TOOL_OPTIONS', 'JDK_JAVA_OPTIONS', 'NODE_EXTRA_CA_CERTS', 'NODE_OPTIONS', 'NODE_PATH',
  'NODE_TLS_REJECT_UNAUTHORIZED', 'PERL5LIB', 'PERL5OPT', 'PYTHONHOME', 'PYTHONPATH', 'PYTHONSTARTUP', 'RUBYLIB', 'RUBYOPT',
  '_JAVA_OPTIONS',
  'AWS_CA_BUNDLE', 'CARGO_HTTP_CAINFO', 'CLOUDSDK_CORE_CUSTOM_CA_CERTS_FILE', 'CURL_CA_BUNDLE', 'DENO_CERT',
  'NIX_SSL_CERT_FILE', 'PIP_CERT', 'REQUESTS_CA_BUNDLE', 'SSL_CERT_DIR', 'SSL_CERT_FILE',
]);
const RESERVED_NAME = /^(?:BASH_FUNC_|CLAUDE_|DYLD_|GH_|GIT_|LC_|LD_|LIBRECHAT_CODE_|MALLOC_|NPM_CONFIG_|PTC_|SANDBOX_|SRT_)|_PROXY$/;
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** Header values: printable ASCII, no space at either end. */
const VALUE = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/;

export function isCommandSecretName(name: unknown): name is string {
  return typeof name === 'string' && NAME.test(name) && !RESERVED_NAMES.has(name) && !RESERVED_NAME.test(name);
}

/** An exact lower-case DNS name: no wildcard, port, IP address or local name. */
export function isCommandSecretHost(host: unknown): host is string {
  if (typeof host !== 'string' || host.length > 253) return false;
  const labels = host.split('.');
  const top = labels[labels.length - 1]!;
  return labels.length > 1 && labels.every((label) => HOST_LABEL.test(label)) && /[a-z]/.test(top) && top !== 'localhost';
}

export function isCommandSecretValue(value: unknown): value is string {
  return typeof value === 'string' && value.length >= COMMAND_SECRET_MIN_LENGTH &&
    value.length <= COMMAND_SECRET_MAX_LENGTH && VALUE.test(value);
}

function isCommandSecret(value: unknown): value is CommandSecret {
  if (typeof value !== 'object' || value === null || Object.keys(value).length !== 3) return false;
  const { name, value: secret, hosts } = value as Record<string, unknown>;
  return isCommandSecretName(name) && isCommandSecretValue(secret) && Array.isArray(hosts) &&
    hosts.length > 0 && hosts.length <= COMMAND_SECRET_MAX_HOSTS && hosts.every(isCommandSecretHost) &&
    new Set(hosts).size === hosts.length;
}

export function areCommandSecrets(value: unknown): value is CommandSecret[] {
  return Array.isArray(value) && value.length > 0 && value.length <= COMMAND_SECRETS_MAX_COUNT &&
    value.every(isCommandSecret) && new Set(value.map(({ name }) => name)).size === value.length;
}

/**
 * What a sealed form is valid for: one worker and one command. Code API may shorten `timeoutMs` and
 * replaces `workspaceInstanceId` with an identifier of its own, so neither is part of it.
 */
export function commandSecretsBinding(workerId: string, request: CommandSecretsRequest): Buffer {
  return createHash('sha256').update(JSON.stringify([
    KEY_CONTEXT,
    workerId,
    request.workspaceId,
    request.worktree ?? null,
    request.cwd ?? null,
    request.detached === true,
    request.command,
    request.environmentAction ? [request.environmentAction.name, request.environmentAction.fingerprint] : null,
  ])).digest();
}

export function exportCommandSecretsKey(key: KeyObject): Buffer {
  return key.export({ format: 'der', type: 'spki' }).subarray(X25519_SPKI_PREFIX.length);
}

export function importCommandSecretsKey(encoded: string): KeyObject {
  return createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, Buffer.from(encoded, 'base64url')]),
    format: 'der',
    type: 'spki',
  });
}

export function deriveCommandSecretsKey(shared: Buffer, sender: Buffer, recipient: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', shared, Buffer.concat([sender, recipient]), KEY_CONTEXT, 32));
}

export interface SealCommandSecretsOptions {
  /** `commandSecrets.publicKey` from the worker's status. */
  publicKey: string;
  workerId: string;
  /** Identifies this request. A worker accepts one form per request, so a retry sends the same form again. */
  requestId: string;
  /** Epoch milliseconds by which the command has to start; at most 24 hours ahead. */
  expiresAt: number;
  secrets: CommandSecret[];
}

/** Seals values for one worker process and one command. Add the result to the request as `secrets`. */
export function sealCommandSecrets(
  request: CommandSecretsRequest,
  { publicKey, workerId, requestId, expiresAt, secrets }: SealCommandSecretsOptions,
): SealedCommandSecrets {
  if (!isCommandSecretsPublicKey(publicKey)) throw new TypeError('Invalid command secrets public key');
  if (!isCommandSecretsRequestId(requestId)) throw new TypeError('Invalid command secrets request ID');
  if (!Number.isSafeInteger(expiresAt)) throw new TypeError('Invalid command secrets expiry');
  if (!areCommandSecrets(secrets)) throw new TypeError('Invalid command secrets');
  const sender = generateKeyPairSync('x25519');
  const senderKey = exportCommandSecretsKey(sender.publicKey);
  const recipient = importCommandSecretsKey(publicKey);
  const key = deriveCommandSecretsKey(
    diffieHellman({ privateKey: sender.privateKey, publicKey: recipient }),
    senderKey,
    exportCommandSecretsKey(recipient),
  );
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(commandSecretsBinding(workerId, request));
  const data = Buffer.concat([
    cipher.update(JSON.stringify({ requestId, expiresAt, secrets }), 'utf8'),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const sealed: SealedCommandSecrets = {
    version: 1,
    senderKey: senderKey.toString('base64url'),
    nonce: nonce.toString('base64url'),
    data: data.toString('base64url'),
  };
  if (!isSealedCommandSecrets(sealed)) throw new TypeError('Command secrets are too large');
  return sealed;
}

export function isCommandSecretsRequestId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(value);
}
