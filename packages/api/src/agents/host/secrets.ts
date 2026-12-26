import type { AppConfig } from '@librechat/data-schemas';
import { AGENT_SIGNING_KEY_MIN_LENGTH } from '~/crypto/signing';

type Env = Readonly<Record<string, string | undefined>>;

/**
 * What only the web process works with: it signs people in, signs this deployment in to its
 * identity providers, sends mail, answers the channel services and opens what is stored encrypted.
 * A run gets what it needs of that with its hand-over (`grant.ts`) or asks for it (`secret.ts`),
 * as it does for its user's sign-in to the sandbox and the file search. `secrets.spec.ts` has the
 * others that `.env.example` names, and fails for one that is in neither list.
 */
export const WEB_SECRETS = [
  'CREDS_KEY',
  'CREDS_KEY_PREVIOUS',
  'CREDS_IV',
  'JWT_SECRET',
  'JWT_REFRESH_SECRET',
  'OPENID_CLIENT_SECRET',
  'OPENID_SESSION_SECRET',
  'SAML_SESSION_SECRET',
  'GOOGLE_CLIENT_SECRET',
  'FACEBOOK_CLIENT_SECRET',
  'GITHUB_CLIENT_SECRET',
  'DISCORD_CLIENT_SECRET',
  'APPLE_PRIVATE_KEY_PATH',
  'LDAP_BIND_CREDENTIALS',
  'ADMIN_PANEL_SESSION_SECRET',
  'EMAIL_PASSWORD',
  'MAILGUN_API_KEY',
  'CHANNEL_SERVICE_TOKEN',
  'DISCORD_SERVICE_TOKEN',
  'DISCORD_EDGE_SIGNING_KEY',
  'CODEAPI_JWT_PRIVATE_KEY',
  'CODEAPI_JWT_PRIVATE_KEY_BASE64',
  'CODEAPI_JWT_PRIVATE_JWK_JSON',
  'RAG_JWT_SECRET',
  'CODE_BRIDGE_ADMIN_TOKEN',
] as const;

const isSet = (value: string | undefined): value is string => Boolean(value?.trim());

/**
 * Some packages load `.env` when they are imported, which fills in whatever has no value yet. An
 * empty value counts as one, so the web process's file cannot bring its secrets in here. Called
 * once this process has read its own file, whose secrets stay for `assertNoWebSecrets` to find.
 */
export function reserveWebSecrets(env: NodeJS.ProcessEnv = process.env): void {
  for (const name of WEB_SECRETS) env[name] ??= '';
}

/**
 * The run process does not start with a secret that is for the web process alone, rather than
 * clear it, because the operating system keeps showing what a process started with. `more` are the
 * names that the configuration gives.
 */
export function assertNoWebSecrets(env: Env, more: readonly string[] = []): void {
  const found = [...new Set([...WEB_SECRETS, ...more])].filter((name) => isSet(env[name]));
  if (found.length === 0) return;
  throw new Error(
    `The agent host must not have the web process's secrets ${found.join(', ')}. Remove them from its environment and from its env file (LIBRECHAT_ENV_PATH, by default .env.agent-host).`,
  );
}

/** Where the operator keeps the tokens that administer the workers of people. */
export const readWorkerTokenNames = (config: Pick<AppConfig, 'endpoints'>): string[] =>
  (config.endpoints?.agents?.statefulCodeSessions?.environments ?? []).flatMap(
    ({ pairing }) => pairing?.tokenEnv ?? [],
  );

/**
 * The key that both processes need for what one signs and the other checks. Each checks it at
 * start, so a missing one does not show only when a person signs in to an action.
 */
export function assertRunHostKeys(env: Env): void {
  const key = env.AGENT_SIGNING_KEY;
  if (!isSet(key) || key.trim().length < AGENT_SIGNING_KEY_MIN_LENGTH) {
    throw new Error(
      `endpoints.agents.host needs AGENT_SIGNING_KEY, the same in both processes, with at least ${AGENT_SIGNING_KEY_MIN_LENGTH} characters`,
    );
  }
  if (key === env.JWT_SECRET) {
    throw new Error(
      'AGENT_SIGNING_KEY must differ from JWT_SECRET when endpoints.agents.host is set',
    );
  }
}
