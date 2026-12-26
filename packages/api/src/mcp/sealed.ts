import { createHash } from 'crypto';
import type { ParsedServerConfig } from './types';
import { getRunSecrets } from '~/agents/host/context';

/**
 * Names a stored credential without opening it. It is made from the encrypted value, which is
 * different each time the same credential is stored, so it says nothing about the credential.
 */
export function markSecret(stored: string): string {
  return createHash('sha256').update(stored).digest('base64url');
}

/**
 * The server with the mark of each stored credential in place of the credential, for a digest
 * that has to be the same in a process that cannot open them.
 */
export function withSecretMarks(config: ParsedServerConfig): ParsedServerConfig {
  const { secretMarks, ...server } = config;
  if (!secretMarks) return config;
  const { apiKey, clientSecret } = secretMarks;
  return {
    ...server,
    ...(server.apiKey && apiKey && { apiKey: { ...server.apiKey, key: apiKey } }),
    ...(server.oauth &&
      clientSecret && { oauth: { ...server.oauth, client_secret: clientSecret } }),
  };
}

/**
 * The server with its key, right before something is sent to it. A run that was handed over holds
 * the key's mark until here, and the web process opens the key. Everywhere else this is `config`.
 */
export async function openServer(config: ParsedServerConfig): Promise<ParsedServerConfig> {
  const { apiKey, dbId, secretMarks } = config;
  const mark = secretMarks?.apiKey;
  if (!mark || !dbId || apiKey?.key !== mark) return config;
  const servers = getRunSecrets()?.servers;
  if (!servers) return config;
  const { key: _mark, ...rest } = apiKey;
  const key = await servers.key({ id: dbId, mark });
  return { ...config, apiKey: key == null ? rest : { ...rest, key } };
}
