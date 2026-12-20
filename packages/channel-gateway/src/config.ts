import { z } from 'zod';
import { isIP } from 'node:net';
import { timingSafeEqual } from 'node:crypto';
import { channelGatewayPolicySchema, tenantIdSchema } from 'librechat-data-provider';
import type { ChannelGatewayPolicy } from 'librechat-data-provider';

const identifier = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^/\\?#\s:]+$/);
const positive = (fallback: number) => z.coerce.number().int().positive().default(fallback);
const environment = z.object({
  PORT: positive(8080).refine((value) => value <= 65535),
  LISTEN_HOST: z
    .string()
    .refine((value) => value === 'localhost' || !!isIP(value))
    .default('0.0.0.0'),
  LIBRECHAT_INTERNAL_URL: z.url().default('http://localhost:3080'),
  CHANNEL_SERVICE_TOKEN: z.string().min(1),
  CHANNEL_TENANT_ID: tenantIdSchema,
  CHANNEL_ID: identifier,
  APP_TITLE: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .regex(/^[^<>|\p{Cc}]+$/u)
    .default('LibreChat'),
  /** Optional deployment assertion; the service policy selects the actual ingress. */
  SLACK_TRANSPORT: z.enum(['socket_mode', 'webhook']).optional(),
  SLACK_APP_TOKEN: z.string().optional(),
  SLACK_API_BASE_URL: z.url().default('https://slack.com/api/'),
  API_CALL_TIMEOUT_MS: positive(10000),
  AGENT_INVOKE_TIMEOUT_MS: positive(120000),
  /** Request bodies read at once from one source address; unset is twice the dispatch capacity. */
  INGRESS_SOURCE_READERS: z.coerce.number().int().positive().optional(),
  /** Request bodies read at once from every source; unset is four times the dispatch capacity. */
  INGRESS_READERS: z.coerce.number().int().positive().optional(),
  /** How long a request body may take to arrive; unset is half the acknowledgement deadline. */
  INGRESS_READ_TIMEOUT_MS: z.coerce.number().int().positive().optional(),
});
type ReaderConfig = Pick<
  GatewayConfig,
  'INGRESS_SOURCE_READERS' | 'INGRESS_READERS' | 'INGRESS_READ_TIMEOUT_MS'
>;
/** The body-read budgets a gateway process was started with, for its HTTP server. */
export function ingressReaders(config: Partial<ReaderConfig>): {
  source?: number;
  total?: number;
  timeoutMs?: number;
} {
  return {
    source: config.INGRESS_SOURCE_READERS,
    total: config.INGRESS_READERS,
    timeoutMs: config.INGRESS_READ_TIMEOUT_MS,
  };
}
export type GatewayConfig = z.infer<typeof environment>;
export type GatewayRuntimeConfig = GatewayConfig & {
  SLACK_TRANSPORT: ChannelGatewayPolicy['transport'];
  socketReconnectDelayMs: number;
  workerConcurrency: number;
};

export type SharedGatewayConfig = Omit<
  GatewayConfig,
  'CHANNEL_TENANT_ID' | 'CHANNEL_ID' | 'SLACK_APP_TOKEN'
>;
export interface DiscordGatewayConfig extends Partial<ReaderConfig> {
  PORT: number;
  LISTEN_HOST: string;
  LIBRECHAT_INTERNAL_URL: string;
  API_CALL_TIMEOUT_MS: number;
  DISCORD_SERVICE_TOKEN: string;
  DISCORD_EDGE_VERIFY_KEY?: string;
}
export type StartupReason =
  | 'invalid_configuration'
  | 'invalid_service_url'
  | 'removed_setting'
  | 'invalid_provider'
  | 'tenant_requires_channel'
  | 'invalid_channel_policy'
  | 'transport_mismatch'
  | 'socket_token_missing'
  | 'discord_token_invalid'
  | 'channel_service_unreachable'
  | 'listen_failed'
  | 'slack_socket_failed';

/**
 * A startup failure an operator can fix. Its message and settings name settings, never values.
 * Plain fields, not constructor parameter properties: the Helm render test loads this file with
 * Node's type stripping, which refuses them.
 */
export class GatewayStartupError extends Error {
  readonly reason: StartupReason;
  readonly settings: readonly string[];
  readonly code?: string;
  constructor(
    reason: StartupReason,
    message: string,
    settings: readonly string[] = [],
    code?: string,
  ) {
    super(message);
    this.reason = reason;
    this.settings = settings;
    if (code) this.code = code;
  }
}

export class DiscordTokenConfigError extends GatewayStartupError {
  constructor() {
    super(
      'discord_token_invalid',
      'DISCORD_SERVICE_TOKEN must be a dedicated credential of at least 32 characters',
      ['DISCORD_SERVICE_TOKEN'],
    );
  }
}

/** The names of the settings a parse rejected, never their values. */
function invalidSettings(issues: readonly z.ZodIssue[]): GatewayStartupError {
  const settings = [...new Set(issues.map((issue) => String(issue.path[0])))];
  return new GatewayStartupError(
    'invalid_configuration',
    `Invalid gateway configuration: ${settings.join(', ')}`,
    settings,
  );
}
export type GatewayBootstrap =
  | { mode: 'single'; config: GatewayConfig }
  | { mode: 'shared'; config: SharedGatewayConfig }
  | { mode: 'discord'; config: DiscordGatewayConfig };

function validateServiceURLs(
  config: Pick<GatewayConfig, 'LIBRECHAT_INTERNAL_URL' | 'SLACK_API_BASE_URL'>,
): void {
  for (const name of ['LIBRECHAT_INTERNAL_URL', 'SLACK_API_BASE_URL'] as const) {
    const url = new URL(config[name]);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new GatewayStartupError('invalid_service_url', 'Invalid gateway service URL', [name]);
  }
}

function validatePolicyEnvironment(env: NodeJS.ProcessEnv): void {
  const removed = [
    'SLACK_NATIVE_SESSIONS',
    'SLACK_LIFECYCLE_REACTIONS',
    'SLACK_SIGNATURE_TOLERANCE_SECS',
  ].filter((key) => env[key] !== undefined);
  if (removed.length)
    throw new GatewayStartupError(
      'removed_setting',
      'Configure gateway features and signature policy in librechat.yaml channel settings',
      removed,
    );
}

export function loadConfig(env: NodeJS.ProcessEnv): GatewayConfig {
  validatePolicyEnvironment(env);
  const input = env;
  const parsed = environment.safeParse(input);
  if (!parsed.success) throw invalidSettings(parsed.error.issues);
  const config = parsed.data;
  validateServiceURLs(config);
  return config;
}

/** A bound gateway supplies both IDs; otherwise the server must authorize shared app bootstrap. */
export function loadBootstrap(env: NodeJS.ProcessEnv): GatewayBootstrap {
  if (env.CHANNEL_PROVIDER === 'discord') {
    const token = env.DISCORD_SERVICE_TOKEN;
    const slack = Buffer.from(env.CHANNEL_SERVICE_TOKEN ?? '');
    const actual = Buffer.from(token ?? '');
    if (
      !token ||
      token.length < 32 ||
      (actual.length === slack.length && timingSafeEqual(actual, slack))
    )
      throw new DiscordTokenConfigError();
    const settings = environment
      .pick({
        PORT: true,
        LISTEN_HOST: true,
        LIBRECHAT_INTERNAL_URL: true,
        API_CALL_TIMEOUT_MS: true,
        INGRESS_SOURCE_READERS: true,
        INGRESS_READERS: true,
        INGRESS_READ_TIMEOUT_MS: true,
      })
      .safeParse(env);
    if (!settings.success) throw invalidSettings(settings.error.issues);
    const url = new URL(settings.data.LIBRECHAT_INTERNAL_URL);
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new GatewayStartupError('invalid_service_url', 'Invalid Discord gateway internal URL', [
        'LIBRECHAT_INTERNAL_URL',
      ]);
    return {
      mode: 'discord',
      config: {
        ...settings.data,
        DISCORD_SERVICE_TOKEN: token,
        DISCORD_EDGE_VERIFY_KEY: env.DISCORD_EDGE_VERIFY_KEY,
      },
    };
  }
  if (env.CHANNEL_PROVIDER && env.CHANNEL_PROVIDER !== 'slack')
    throw new GatewayStartupError('invalid_provider', 'Invalid channel provider', [
      'CHANNEL_PROVIDER',
    ]);
  if (env.CHANNEL_ID?.trim()) return { mode: 'single', config: loadConfig(env) };
  if (env.CHANNEL_TENANT_ID?.trim() && env.CHANNEL_TENANT_ID !== '_')
    throw new GatewayStartupError(
      'tenant_requires_channel',
      'CHANNEL_ID is required for a tenant-bound gateway',
      ['CHANNEL_ID'],
    );
  validatePolicyEnvironment(env);
  const parsed = environment
    .omit({ CHANNEL_TENANT_ID: true, CHANNEL_ID: true, SLACK_APP_TOKEN: true })
    .safeParse(env);
  if (!parsed.success) throw invalidSettings(parsed.error.issues);
  validateServiceURLs(parsed.data);
  return { mode: 'shared', config: parsed.data };
}

/** Bootstrap settings cannot override the server's current installation/ingress policy. */
export function resolveGatewayConfig(
  config: GatewayConfig,
  value: z.input<typeof channelGatewayPolicySchema>,
): GatewayRuntimeConfig {
  const parsed = channelGatewayPolicySchema.safeParse(value);
  if (!parsed.success)
    throw new GatewayStartupError('invalid_channel_policy', 'Invalid channel gateway policy');
  const policy = parsed.data;
  if (config.SLACK_TRANSPORT && config.SLACK_TRANSPORT !== policy.transport)
    throw new GatewayStartupError(
      'transport_mismatch',
      'Gateway transport does not match channel policy',
      ['SLACK_TRANSPORT'],
    );
  if (policy.transport === 'socket_mode' && !config.SLACK_APP_TOKEN)
    throw new GatewayStartupError(
      'socket_token_missing',
      'SLACK_APP_TOKEN is required for Socket Mode',
      ['SLACK_APP_TOKEN'],
    );
  return {
    ...config,
    SLACK_TRANSPORT: policy.transport,
    socketReconnectDelayMs: policy.socketReconnectDelayMs,
    workerConcurrency: policy.workerConcurrency,
  };
}
