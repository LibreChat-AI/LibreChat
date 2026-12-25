import { createHmac } from 'node:crypto';
import { decryptV2, encryptV2, logger } from '@librechat/data-schemas';
import type { ParsedServerConfig } from '~/mcp/types';
import { getSafeErrorMetadata } from '~/utils/errors';
import { withSecretMarks } from '~/mcp/sealed';

/** An inspected server as the shared store holds it. */
export type StoredServerConfig = ParsedServerConfig & { sealed?: string };

/** What only a sign-in sends. Everything else is needed by whoever connects. */
interface SignInSecrets {
  clientSecret?: string;
  oauthHeaders?: Record<string, string>;
}

const MARK_KEY_DOMAIN = 'librechat:mcp:sign-in-secret-mark:v1';
/** A value that names where its secret comes from is none itself, and says how to connect. */
const isSecret = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && !/\$\{[^{}]+\}|\{\{[^{}]+\}\}/.test(value);

function listSecrets(config: ParsedServerConfig): SignInSecrets | undefined {
  const { client_secret: clientSecret } = config.oauth ?? {};
  const oauthHeaders = Object.fromEntries(
    Object.entries(config.oauth_headers ?? {}).filter(([, value]) => isSecret(value)),
  );
  const hasHeaders = Object.keys(oauthHeaders).length > 0;
  if (!isSecret(clientSecret) && !hasHeaders) return undefined;
  return {
    ...(isSecret(clientSecret) && { clientSecret }),
    ...(hasHeaders && { oauthHeaders }),
  };
}

/**
 * The server with a mark for each secret of its sign-in. The mark is the same at every start and on
 * every replica, and equal secrets at two servers have different ones. A mark that is there already
 * is kept: it stands for the stored form of the secret, or the entry is filed under another name.
 */
export function markSignInSecrets(name: string, config: ParsedServerConfig): ParsedServerConfig {
  const credentialsKey = process.env.CREDS_KEY;
  const secrets = listSecrets(config);
  if (!credentialsKey || !secrets) return config;
  const key = createHmac('sha256', credentialsKey).update(MARK_KEY_DOMAIN).digest();
  const mark = (field: string, value: string) =>
    createHmac('sha256', key)
      .update(JSON.stringify([name, field, value]))
      .digest('base64url');
  const { clientSecret, oauthHeaders } = secrets;
  const headers = Object.entries(oauthHeaders ?? {}).map(([header, value]) => [
    header,
    mark(`oauth_headers.${header}`, value),
  ]);
  return {
    ...config,
    secretMarks: {
      ...(clientSecret && { clientSecret: mark('oauth.client_secret', clientSecret) }),
      ...config.secretMarks,
      ...(headers.length > 0 && {
        oauthHeaders: { ...Object.fromEntries(headers), ...config.secretMarks?.oauthHeaders },
      }),
    },
  };
}

/** The marked server as it is stored: what only a sign-in sends is encrypted, as one value. */
export async function sealServer(config: ParsedServerConfig): Promise<StoredServerConfig> {
  const secrets = listSecrets(config);
  if (!secrets || !process.env.CREDS_KEY) return config;
  const sealed = await encryptV2(JSON.stringify(secrets));
  const stored: StoredServerConfig = { ...config, sealed };
  if (stored.oauth && secrets.clientSecret) {
    const { client_secret: _secret, ...oauth } = stored.oauth;
    stored.oauth = oauth;
  }
  if (secrets.oauthHeaders) {
    const isSealed = new Set(Object.keys(secrets.oauthHeaders));
    stored.oauth_headers = Object.fromEntries(
      Object.entries(config.oauth_headers ?? {}).filter(([header]) => !isSealed.has(header)),
    );
  }
  return stored;
}

function parseSecrets(text: string): SignInSecrets {
  const secrets: SignInSecrets = JSON.parse(text);
  return secrets;
}

/**
 * The server as it was before it was sealed. A process without `CREDS_KEY` gets each secret's mark
 * in its place. Nothing where the sealed value does not open: the server then has to be inspected
 * again, and is never taken for one without the secret.
 */
export async function unsealServer(
  name: string,
  stored: StoredServerConfig,
): Promise<ParsedServerConfig | undefined> {
  const { sealed, ...config } = stored;
  if (sealed == null) return stored;
  if (!process.env.CREDS_KEY)
    return { ...withSecretMarks(config), secretMarks: config.secretMarks };
  try {
    const { clientSecret, oauthHeaders } = parseSecrets(await decryptV2(sealed));
    return {
      ...config,
      ...(config.oauth &&
        clientSecret && { oauth: { ...config.oauth, client_secret: clientSecret } }),
      ...(oauthHeaders && { oauth_headers: { ...config.oauth_headers, ...oauthHeaders } }),
    };
  } catch (error) {
    logger.warn(
      `[MCP][${name}] The stored sign-in credentials do not open; the server is inspected again`,
      getSafeErrorMetadata(error),
    );
    return undefined;
  }
}
