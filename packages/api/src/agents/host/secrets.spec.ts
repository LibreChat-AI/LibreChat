import fs from 'node:fs';
import path from 'node:path';
import { assertNoWebSecrets, WEB_SECRETS, reserveWebSecrets } from './secrets';

/** What a run works with, so the run process has these too. */
const SHARED = [
  ...['MONGO_URI', 'REDIS_URI', 'REDIS_PASSWORD', 'MEILI_MASTER_KEY'],
  ...['AGENT_SIGNING_KEY', 'RAG_JWT_SECRET', 'RAG_OPENAI_API_KEY'],
  ...['CREDS_KEY', 'CREDS_KEY_PREVIOUS', 'CREDS_IV'],
  /** Files. */
  ...['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'FIREBASE_API_KEY'],
  ...['CLOUDFRONT_KEY_PAIR_ID', 'CLOUDFRONT_PRIVATE_KEY', 'IMAGE_SIGNING_KEY_PATH'],
  /** Models. */
  ...['ANTHROPIC_API_KEY', 'ANYSCALE_API_KEY', 'APIPIE_API_KEY', 'AZURE_API_KEY'],
  ...['BEDROCK_AWS_ACCESS_KEY_ID', 'BEDROCK_AWS_BEARER_TOKEN', 'BEDROCK_AWS_SECRET_ACCESS_KEY'],
  ...['BEDROCK_AWS_SESSION_TOKEN', 'COHERE_API_KEY', 'DATABRICKS_API_KEY', 'DEEPSEEK_API_KEY'],
  ...['FIREWORKS_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_KEY', 'GOOGLE_SERVICE_KEY_FILE'],
  ...['GROQ_API_KEY', 'HUGGINGFACE_TOKEN', 'MISTRAL_API_KEY', 'OPENAI_API_KEY'],
  ...['OPENAI_MODERATION_API_KEY', 'OPENROUTER_KEY', 'PERPLEXITY_API_KEY', 'SHUTTLEAI_API_KEY'],
  ...['TOGETHERAI_API_KEY', 'UNIFY_API_KEY', 'XAI_API_KEY', 'STT_API_KEY', 'TTS_API_KEY'],
  /** Tools. */
  'CODE_BRIDGE_ADMIN_TOKEN',
  ...['AZURE_AI_SEARCH_API_KEY', 'FIRECRAWL_API_KEY', 'FLUX_API_KEY', 'GOOGLE_SEARCH_API_KEY'],
  ...['IMAGE_GEN_OAI_API_KEY', 'JINA_API_KEY', 'KEENABLE_API_KEY', 'OPENWEATHER_API_KEY'],
  ...['SERPER_API_KEY', 'TAVILY_API_KEY', 'TRAVERSAAL_API_KEY', 'ZAPIER_NLA_API_KEY'],
  ...['CODEAPI_JWT_PRIVATE_JWK_JSON', 'CODEAPI_JWT_PRIVATE_KEY', 'LIBRECHAT_CODE_API_KEY'],
  'CODEAPI_JWT_PRIVATE_KEY_BASE64',
  /** Traces. */
  ...['LANGFUSE_PUBLIC_KEY', 'LANGFUSE_SECRET_KEY'],
];

/** Read by another program than these two, such as a channel's worker or a trace collector. */
const ELSEWHERE = [
  ...['SLACK_APP_TOKEN', 'DISCORD_EDGE_VERIFY_KEY', 'E2E_USER_PASSWORD'],
  ...['LANGFUSE_FANOUT_METRICS_SECRET', 'LANGFUSE_FANOUT_REDIS_PASSWORD'],
  'LANGFUSE_FANOUT_REDIS_URI',
];

/** Named like a secret, but public or a setting. `SAML_CERT` is the identity provider's own. */
const OPEN = [
  ...['SAML_CERT', 'LDAP_CA_CERT_PATH', 'IMAGE_SIGNING_CERT_PATH', 'APPLE_KEY_ID'],
  ...['RUM_PUBLIC_TOKEN', 'CSP_REPORT_URI', 'OPENID_POST_LOGOUT_REDIRECT_URI'],
  ...['AGENT_RUN_KEY_MAX', 'AGENT_RUN_KEY_WINDOW', 'ALLOW_PASSKEY_LOGIN', 'ALLOW_PASSWORD_RESET'],
  ...['MAX_PASSKEYS_PER_USER', 'MIN_PASSWORD_LENGTH', 'PASSKEY_ORIGINS', 'PASSKEY_RP_ID'],
  ...['PASSKEY_RP_NAME', 'PASSKEY_STEPUP_MAX', 'PASSKEY_STEPUP_WINDOW'],
  ...['OPENID_ADMIN_ROLE_TOKEN_KIND', 'OPENID_REQUIRED_ROLE_TOKEN_KIND', 'OPENID_REUSE_TOKENS'],
  ...['OPENID_ROLE_TOKEN_AUDIENCE', 'REFRESH_TOKEN_EXPIRY', 'REFRESH_TOKEN_GRACE_MS'],
  ...['REDIS_KEY_PREFIX', 'REDIS_KEY_PREFIX_VAR', 'LANGFUSE_FANOUT_REDIS_KEY_PREFIX'],
  ...['LANGFUSE_FANOUT_TRACE_DESTINATION_KEYS', 'RESET_PASSWORD_MAX', 'RESET_PASSWORD_WINDOW'],
  ...['RESET_PASSWORD_SUBMISSION_MAX', 'RESET_PASSWORD_SUBMISSION_WINDOW'],
  ...['RESET_PASSWORD_SUBMISSION_VIOLATION_SCORE', 'RESET_PASSWORD_VIOLATION_SCORE'],
];

const SECRET_LIKE =
  /(^|_)(SECRET|PASSWORD|CREDENTIALS?|CERT|TOKENS?|KEYS?|IV|JWK|URI|PRIVATE|PASSKEYS?)(_|$)/;

/** Every name the example file sets or offers that reads like a secret. */
function readNames(): string[] {
  const file = path.resolve(__dirname, '../../../../../.env.example');
  const names = fs.readFileSync(file, 'utf8').matchAll(/^#? ?([A-Z][A-Z0-9_]*)=/gm);
  return [...new Set([...names].map(([, name]) => name))].filter((name) => SECRET_LIKE.test(name));
}

/** What a package does that loads an environment file when it is imported. */
function load(env: NodeJS.ProcessEnv, file: Record<string, string>): void {
  for (const [name, value] of Object.entries(file)) {
    if (!Object.prototype.hasOwnProperty.call(env, name)) env[name] = value;
  }
}

describe('the secrets of the web process', () => {
  it('are told apart from the others that a deployment can set', () => {
    const lists = [WEB_SECRETS, SHARED, ELSEWHERE, OPEN];
    const sorted = lists.flatMap((list): readonly string[] => list);
    expect(new Set(sorted).size).toBe(sorted.length);
    /** A new one goes to `WEB_SECRETS`, unless a run needs it. */
    expect(readNames().filter((name) => !sorted.includes(name))).toEqual([]);
    expect(sorted.filter((name) => !readNames().includes(name))).toEqual([]);
  });

  it('are not filled in from a file that is loaded later', () => {
    const env: NodeJS.ProcessEnv = { AGENT_SIGNING_KEY: 'key' };
    reserveWebSecrets(env);
    load(env, Object.fromEntries([...WEB_SECRETS, 'OTHER'].map((name) => [name, 'secret'])));

    expect(() => assertNoWebSecrets(env)).not.toThrow();
    expect(Object.values(env)).toEqual(['key', ...WEB_SECRETS.map(() => ''), 'secret']);
  });

  it('stop its start when they are its own, named without their value', () => {
    const env: NodeJS.ProcessEnv = { JWT_SECRET: 'private-value' };
    reserveWebSecrets(env);
    expect(() => assertNoWebSecrets(env)).toThrow('JWT_SECRET');
    expect(() => assertNoWebSecrets(env)).not.toThrow(/private-value/);
  });
});
