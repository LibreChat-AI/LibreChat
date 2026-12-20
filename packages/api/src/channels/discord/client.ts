import { z } from 'zod';
import { createHash } from 'node:crypto';
import { channelSnowflakeSchema, discordIconHashSchema } from 'librechat-data-provider';
import type { CommandName } from './manifest';
import { desired, remoteCommands } from './manifest';

const api = 'https://discord.com/api/v10';
const scopes = ['bot', 'applications.commands', 'guilds'] as const;
const manageGuildOrAdministrator = BigInt(32) | BigInt(8);
const permissions = z
  .string()
  .regex(/^(0|[1-9]\d{0,19})$/)
  .refine((value) => value.length < 20 || value <= '18446744073709551615');
const administrator = BigInt(8);
const allPermissions = (BigInt(1) << BigInt(64)) - BigInt(1);
const overwriteSchema = z.object({
  id: channelSnowflakeSchema,
  type: z.number().int(),
  allow: permissions,
  deny: permissions,
});
const guildPermissionsSchema = z.object({
  id: channelSnowflakeSchema,
  owner_id: channelSnowflakeSchema,
  roles: z.array(z.object({ id: channelSnowflakeSchema, permissions })),
});
const guildMemberSchema = z.object({
  roles: z.array(channelSnowflakeSchema),
});
const channelSchema = z.object({
  id: channelSnowflakeSchema,
  guild_id: channelSnowflakeSchema,
  type: z.number().int(),
  name: z
    .string()
    .trim()
    .max(100)
    .nullish()
    .transform((value) => (value && value.length > 0 ? value : undefined)),
  permission_overwrites: z
    .array(overwriteSchema)
    .nullish()
    .transform((value) => value ?? []),
});
const guildSchema = z.object({ id: channelSnowflakeSchema, name: z.string().min(1).max(256) });
/** A malformed image hash is dropped rather than failing the read it rides on. */
const iconSchema = discordIconHashSchema
  .nullish()
  .catch(undefined)
  .transform((value) => value ?? undefined);
const guildIconSchema = guildSchema.extend({ icon: iconSchema });
const applicationSchema = z.object({
  id: channelSnowflakeSchema,
  name: z.string().min(1).max(100),
  icon: iconSchema,
  bot: z
    .object({ id: channelSnowflakeSchema, bot: z.literal(true).optional(), avatar: iconSchema })
    .optional(),
  verify_key: z.string().regex(/^[a-f0-9]{64}$/i),
  bot_require_code_grant: z.boolean(),
});
const botSchema = z.object({
  id: channelSnowflakeSchema,
  bot: z.literal(true),
  avatar: iconSchema,
});
const grantSchema = z.object({
  access_token: z.string().min(1).max(4096),
  token_type: z.literal('Bearer'),
  scope: z.string().max(8192),
  guild: guildSchema,
});
const identityGrantSchema = z.object({
  access_token: z.string().min(1).max(4096),
  token_type: z.literal('Bearer'),
  scope: z.string().max(8192),
});
const identitySchema = z.object({
  application: z.object({ id: channelSnowflakeSchema }),
  scopes: z.array(z.string()).max(100),
  user: z.object({ id: channelSnowflakeSchema }),
});
const authorizationSchema = z.object({
  application: z.object({ id: channelSnowflakeSchema }),
  scopes: z.array(z.string()).max(100),
});
const userGuildsSchema = z
  .array(
    z.object({
      id: channelSnowflakeSchema,
      owner: z.boolean(),
      permissions,
    }),
  )
  .max(200);

export interface DiscordProviderConfig {
  redirectUri: string;
  requestTimeoutMs: number;
  maxResponseBytes: number;
  /** Requested bot permissions, selected by the host's enabled capabilities. */
  botPermissions: string;
  /** Lifetime of cached bot-token metadata reads; 0 or absent disables the cache. */
  metadataCacheMs?: number;
  /** How long a process alone remembers a refusal without a cache lifetime; 0 disables. */
  refusalMemoryMs?: number;
  /** Refused lookups one process remembers before it starts over. */
  refusalMemorySize?: number;
}

/** Short-lived shared store for parsed Discord metadata; failures are treated as misses. */
export interface DiscordMetadataCache {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown, ttl: number): Promise<unknown>;
}

/**
 * Process-wide state for bot-token lookups, shared by every client a factory creates: identical
 * lookups in flight share one request, and a 429 pauses that token's lookups until it lifts.
 */
export interface DiscordLookupState {
  inflight: Map<string, Promise<unknown>>;
  pausedUntil: Map<string, number>;
  /** Refused lookups, remembered here even when no shared cache is configured. */
  refusedUntil?: Map<string, number>;
}

export function createDiscordLookupState(): DiscordLookupState {
  return { inflight: new Map(), pausedUntil: new Map(), refusedUntil: new Map() };
}

/** How long a refused lookup (401, 403, 404) is remembered, at most. */
const refusalCacheMs = 60_000;
/** The longest a 429 pauses a token's lookups. */
const maxPauseMs = 60_000;

export interface VerifiedDiscordApplication {
  applicationId: string;
  botUserId: string;
  publicKey: string;
  name: string;
  /** Public image hashes: the application's icon and its bot user's avatar. */
  icon?: string;
  avatar?: string;
}

export interface VerifiedDiscordGuildInstallation {
  application: VerifiedDiscordApplication;
  guildId: string;
  guildName: string;
  guildIcon?: string;
}
export type DiscordProviderError =
  | 'invalid_input'
  | 'application_changed'
  | 'unsupported_installation'
  | 'unsupported_channel'
  | 'invalid_grant'
  | 'guild_changed'
  | 'missing_permissions'
  | 'provider_refused'
  | 'provider_unavailable'
  | 'rate_limited'
  | 'timeout'
  | 'malformed_response'
  | 'response_too_large';
export type DiscordProviderResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: DiscordProviderError } };

export interface VerifyDiscordApplication {
  applicationId: string;
  botToken: string;
  expectedBotUserId?: string;
  expectedPublicKey?: string;
  /** Skips cached metadata; required when the answer authorizes a write. */
  fresh?: boolean;
}

export interface ExchangeDiscordGuild {
  application: VerifiedDiscordApplication;
  botToken: string;
  clientSecret: string;
  code: string;
  issuer: string;
  /** Trusted reconnect scope from stored state, never a callback guild_id hint. */
  expectedGuildId?: string;
}

export interface DiscordProviderClient {
  commands(
    applicationId: string,
    token: string,
  ): Promise<DiscordProviderResult<z.infer<typeof remoteCommands>>>;
  writeCommand(
    applicationId: string,
    token: string,
    name: CommandName,
    id?: string,
  ): Promise<DiscordProviderResult<unknown>>;
  verifyApplication(
    input: VerifyDiscordApplication,
  ): Promise<DiscordProviderResult<VerifiedDiscordApplication>>;
  inspectChannel(input: {
    application: VerifiedDiscordApplication;
    guildId: string;
    channelId: string;
    memberId?: string;
    botToken: string;
    /** Skips cached metadata; required when the answer authorizes a write. */
    fresh?: boolean;
  }): Promise<
    DiscordProviderResult<{
      channelId: string;
      name?: string;
      missingNativePermissions: Array<'SEND_MESSAGES' | 'READ_MESSAGE_HISTORY'>;
    }>
  >;
  authorizationURL(input: {
    applicationId: string;
    state: string;
    guildId?: string;
  }): DiscordProviderResult<string>;
  exchangeGuild(
    input: ExchangeDiscordGuild,
  ): Promise<DiscordProviderResult<VerifiedDiscordGuildInstallation>>;
  /** Reads the application's icon and its bot's avatar hashes with the bot token. */
  applicationIcon(input: {
    applicationId: string;
    botToken: string;
  }): Promise<DiscordProviderResult<{ icon?: string; avatar?: string }>>;
  /** Reads a server's public icon hash with the bot token; absent when the server has none. */
  guildIcon(input: {
    applicationId: string;
    guildId: string;
    botToken: string;
  }): Promise<DiscordProviderResult<{ icon?: string }>>;
  /** Authorization URL that only identifies the Discord account, bound to a PKCE challenge. */
  identityURL(input: {
    applicationId: string;
    state: string;
    challenge: string;
  }): DiscordProviderResult<string>;
  /** Names the Discord account behind a code. The access token never leaves this exchange. */
  exchangeIdentity(input: {
    applicationId: string;
    clientSecret: string;
    code: string;
    verifier: string;
    issuer: string;
  }): Promise<DiscordProviderResult<{ userId: string }>>;
}

export class ProviderFailure extends Error {
  constructor(
    readonly code: DiscordProviderError,
    readonly retryAfterMs?: number,
    readonly global = false,
  ) {
    super(code);
    this.name = 'ProviderFailure';
  }
}
function failure(code: DiscordProviderError): never {
  throw new ProviderFailure(code);
}
const resultError = (error: unknown): { ok: false; error: { code: DiscordProviderError } } => ({
  ok: false,
  error: { code: error instanceof ProviderFailure ? error.code : 'provider_unavailable' },
});
function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  return result.success ? result.data : failure('malformed_response');
}
function credential(value: string): void {
  if (typeof value !== 'string' || value.length > 4096 || !/^[!-~]+$/.test(value))
    failure('invalid_input');
}
const secret = /^[A-Za-z0-9_-]{43}$/;
function snowflake(value: string): void {
  if (!channelSnowflakeSchema.safeParse(value).success) failure('invalid_input');
}
function trustedRedirect(value: string): string {
  const url = new URL(value);
  if (
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new TypeError('Discord requires a trusted callback URL');
  return url.toString();
}

function computeChannelPermissions(input: {
  guildId: string;
  ownerId: string;
  roles: readonly { id: string; permissions: string }[];
  memberId: string;
  memberRoleIds: readonly string[];
  overwrites: readonly { id: string; type: number; allow: string; deny: string }[];
}): bigint {
  if (input.ownerId === input.memberId) return allPermissions;
  const rolePermissions = new Map(input.roles.map((role) => [role.id, BigInt(role.permissions)]));
  let mask = rolePermissions.get(input.guildId) ?? BigInt(0);
  for (const roleId of input.memberRoleIds) mask |= rolePermissions.get(roleId) ?? BigInt(0);
  if ((mask & administrator) === administrator) return allPermissions;
  const everyone = input.overwrites.find(
    (overwrite) => overwrite.type === 0 && overwrite.id === input.guildId,
  );
  if (everyone) {
    mask &= ~BigInt(everyone.deny);
    mask |= BigInt(everyone.allow);
  }
  const memberRoles = new Set(input.memberRoleIds);
  let allow = BigInt(0);
  let deny = BigInt(0);
  for (const overwrite of input.overwrites) {
    if (overwrite.type === 0 && overwrite.id !== input.guildId && memberRoles.has(overwrite.id)) {
      allow |= BigInt(overwrite.allow);
      deny |= BigInt(overwrite.deny);
    }
  }
  mask &= ~deny;
  mask |= allow;
  const member = input.overwrites.find(
    (overwrite) => overwrite.type === 1 && overwrite.id === input.memberId,
  );
  if (member) {
    mask &= ~BigInt(member.deny);
    mask |= BigInt(member.allow);
  }
  return mask;
}

/**
 * The service host must check active LibreChat organization administrator authority
 * before and after network work, and bind/claim OAuth state before exchanging a code.
 * Discord guild management rights do not grant a LibreChat execution identity.
 */
export function createDiscordProviderClient(deps: {
  config: DiscordProviderConfig;
  fetch: (url: string, init: RequestInit, applicationId?: string) => Promise<Response>;
  cache?: DiscordMetadataCache;
  lookups?: DiscordLookupState;
}): DiscordProviderClient {
  const {
    requestTimeoutMs,
    maxResponseBytes,
    botPermissions,
    metadataCacheMs = 0,
    refusalMemoryMs = 10_000,
    refusalMemorySize = 4096,
  } = deps.config;
  const lookups = deps.lookups ?? createDiscordLookupState();
  const redirectUri = trustedRedirect(deps.config.redirectUri);
  if (
    !Number.isSafeInteger(requestTimeoutMs) ||
    requestTimeoutMs < 1 ||
    !Number.isSafeInteger(maxResponseBytes) ||
    maxResponseBytes < 1 ||
    !Number.isSafeInteger(metadataCacheMs) ||
    metadataCacheMs < 0 ||
    !permissions.safeParse(botPermissions).success
  )
    throw new TypeError('Invalid Discord provider configuration');

  async function request(
    path: string,
    init: RequestInit,
    applicationId?: string,
  ): Promise<unknown> {
    const controller = new AbortController();
    let rejectTimeout: (reason: ProviderFailure) => void = () => {};
    const expired = new Promise<never>((_resolve, reject) => {
      rejectTimeout = reject;
    });
    const timer = setTimeout(() => {
      rejectTimeout(new ProviderFailure('timeout'));
      controller.abort();
    }, requestTimeoutMs);
    async function read(): Promise<unknown> {
      const response = await deps.fetch(
        `${api}${path}`,
        {
          ...init,
          cache: 'no-store',
          redirect: 'error',
          signal: controller.signal,
        },
        applicationId,
      );
      if (controller.signal.aborted) {
        void response.body?.cancel().catch(() => {});
        failure('timeout');
      }
      if (response.status >= 300 && response.status < 400) {
        void response.body?.cancel().catch(() => {});
        failure('provider_refused');
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        if (response.status === 429) {
          const seconds = Number(response.headers.get('retry-after'));
          throw new ProviderFailure(
            'rate_limited',
            Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds * 1000) : 1000,
            response.headers.get('x-ratelimit-scope') === 'global' ||
              response.headers.get('x-ratelimit-global') === 'true',
          );
        }
        if (response.status >= 500) failure('provider_unavailable');
        failure('provider_refused');
      }
      const declaredLength = response.headers.get('content-length');
      if (declaredLength && Number(declaredLength) > maxResponseBytes) {
        void response.body?.cancel().catch(() => {});
        failure('response_too_large');
      }
      const reader = response.body?.getReader();
      if (!reader) failure('malformed_response');
      const abort = () => {
        void reader.cancel().catch(() => {});
      };
      controller.signal.addEventListener('abort', abort, { once: true });
      const chunks: Uint8Array[] = [];
      let length = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          length += value.byteLength;
          if (length > maxResponseBytes) failure('response_too_large');
          chunks.push(value);
        }
        if (controller.signal.aborted) failure('timeout');
        try {
          return JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          return failure('malformed_response');
        }
      } finally {
        controller.signal.removeEventListener('abort', abort);
        void reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    }
    try {
      return await Promise.race([read(), expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  const cache = metadataCacheMs > 0 ? deps.cache : undefined;
  const refused = z.object({ refused: z.literal('provider_refused') });
  /**
   * Bot-token GET for read-only metadata. Only the schema-parsed value is cached, under a
   * digest of the token, so a rotated token never shares entries and no credential is stored.
   * A `fresh` read skips cached values but refreshes them with what it read. Refusals are
   * remembered briefly and a 429 pauses the token, so repeated reads do not spend Discord's
   * invalid request budget, which is shared with interaction replies.
   */
  async function lookup<T>(
    kind: string,
    path: string,
    token: string,
    schema: z.ZodType<T>,
    fresh = false,
    applicationId?: string,
  ): Promise<T> {
    const owner = createHash('sha256').update(token).digest('hex');
    const key = `${owner}:${kind}:${path}`;
    for (const id of [owner, key]) {
      const until = lookups.pausedUntil.get(id);
      if (until === undefined) continue;
      if (until > Date.now()) failure('rate_limited');
      lookups.pausedUntil.delete(id);
    }
    const refusal = lookups.refusedUntil?.get(key);
    if (refusal !== undefined && refusal <= Date.now()) lookups.refusedUntil?.delete(key);
    else if (refusal !== undefined && !fresh) failure('provider_refused');
    if (cache && !fresh) {
      let stored: unknown;
      try {
        stored = await cache.get(key);
      } catch {
        // An unavailable cache is a miss.
      }
      if (refused.safeParse(stored).success) failure('provider_refused');
      const hit = schema.safeParse(stored);
      if (hit.success) return hit.data;
    }
    const remember = async (value: unknown, ttl: number) => {
      try {
        await cache?.set(key, value, ttl);
      } catch {
        // The provider answer stands even when it cannot be cached.
      }
    };
    const load = async () => {
      try {
        const value = parse(
          schema,
          await request(path, { headers: { Authorization: `Bot ${token}` } }, applicationId),
        );
        lookups.refusedUntil?.delete(key);
        await remember(value, metadataCacheMs);
        return value;
      } catch (error) {
        if (error instanceof ProviderFailure && error.code === 'provider_refused') {
          const memory = lookups.refusedUntil;
          const lifetime = Math.min(metadataCacheMs || refusalMemoryMs, refusalCacheMs);
          if (memory && memory.size >= refusalMemorySize) memory.clear();
          if (lifetime > 0) memory?.set(key, Date.now() + lifetime);
          await remember({ refused: error.code }, Math.min(metadataCacheMs, refusalCacheMs));
        }
        if (error instanceof ProviderFailure && error.code === 'rate_limited') {
          const id = error.global ? owner : key;
          const until = Date.now() + Math.min(error.retryAfterMs ?? 1000, maxPauseMs);
          lookups.pausedUntil.set(id, until);
          setTimeout(
            () => {
              if (lookups.pausedUntil.get(id) === until) lookups.pausedUntil.delete(id);
            },
            Math.max(0, until - Date.now()),
          ).unref();
        }
        throw error;
      }
    };
    const flight = `${fresh ? 'fresh' : 'cached'}:${key}`;
    let pending = lookups.inflight.get(flight) as Promise<T> | undefined;
    if (!pending) {
      pending = load().finally(() => lookups.inflight.delete(flight));
      lookups.inflight.set(flight, pending);
    }
    return pending;
  }

  async function verifiedApplication(
    input: VerifyDiscordApplication,
  ): Promise<VerifiedDiscordApplication> {
    snowflake(input.applicationId);
    credential(input.botToken);
    /**
     * One after the other: until Discord has named the rate limit buckets of a token's routes,
     * the pacer sends their reads one at a time, and a read waiting there uses up its timeout.
     */
    const app = await lookup(
      'application',
      '/applications/@me',
      input.botToken,
      applicationSchema,
      input.fresh,
      input.applicationId,
    );
    const bot = await lookup(
      'bot',
      '/users/@me',
      input.botToken,
      botSchema,
      input.fresh,
      input.applicationId,
    );
    if (
      app.id !== input.applicationId ||
      (app.bot !== undefined && app.bot.id !== bot.id) ||
      (input.expectedBotUserId !== undefined && bot.id !== input.expectedBotUserId) ||
      (input.expectedPublicKey !== undefined &&
        app.verify_key.toLowerCase() !== input.expectedPublicKey.toLowerCase())
    )
      failure('application_changed');
    if (!app.bot_require_code_grant) failure('unsupported_installation');
    const avatar = bot.avatar ?? app.bot?.avatar;
    return {
      applicationId: app.id,
      botUserId: bot.id,
      publicKey: app.verify_key.toLowerCase(),
      name: app.name,
      ...(app.icon && { icon: app.icon }),
      ...(avatar && { avatar }),
    };
  }

  return {
    async verifyApplication(input) {
      try {
        return { ok: true, value: await verifiedApplication(input) };
      } catch (error) {
        return resultError(error);
      }
    },
    async commands(applicationId, token) {
      try {
        snowflake(applicationId);
        credential(token);
        const data = await request(
          '/applications/' + applicationId + '/commands?with_localizations=true',
          { headers: { Authorization: 'Bot ' + token } },
          applicationId,
        );
        return { ok: true, value: parse(remoteCommands, data) };
      } catch (error) {
        return resultError(error);
      }
    },
    async writeCommand(applicationId, token, name, id) {
      try {
        snowflake(applicationId);
        if (id) snowflake(id);
        credential(token);
        const data = await request(
          '/applications/' + applicationId + '/commands' + (id ? '/' + id : ''),
          {
            method: id ? 'PATCH' : 'POST',
            headers: { Authorization: 'Bot ' + token, 'Content-Type': 'application/json' },
            body: JSON.stringify(desired(name)),
          },
          applicationId,
        );
        return { ok: true, value: data };
      } catch (error) {
        return resultError(error);
      }
    },
    async inspectChannel({ application, guildId, channelId, memberId, botToken, fresh }) {
      try {
        snowflake(guildId);
        snowflake(channelId);
        if (memberId !== undefined) snowflake(memberId);
        const bot = await verifiedApplication({
          applicationId: application.applicationId,
          botToken,
          expectedPublicKey: application.publicKey,
          expectedBotUserId: application.botUserId,
          fresh,
        });
        const targetMemberId = memberId ?? bot.botUserId;
        const [channel, guild, member] = await Promise.all([
          lookup(
            'channel',
            `/channels/${channelId}`,
            botToken,
            channelSchema,
            fresh,
            application.applicationId,
          ),
          lookup(
            'roles',
            `/guilds/${guildId}`,
            botToken,
            guildPermissionsSchema,
            fresh,
            application.applicationId,
          ),
          lookup(
            'member',
            `/guilds/${guildId}/members/${targetMemberId}`,
            botToken,
            guildMemberSchema,
            fresh,
            application.applicationId,
          ),
        ]);
        if (channel.id !== channelId || channel.guild_id !== guildId || guild.id !== guildId)
          failure('guild_changed');
        if (channel.type !== 0) failure('unsupported_channel');
        const mask = computeChannelPermissions({
          guildId,
          ownerId: guild.owner_id,
          roles: guild.roles,
          memberId: targetMemberId,
          memberRoleIds: member.roles,
          overwrites: channel.permission_overwrites,
        });
        const permitted = (bit: number) => (mask & BigInt(bit)) !== BigInt(0);
        if (!permitted(1024)) failure('missing_permissions');
        const missingNativePermissions: Array<'SEND_MESSAGES' | 'READ_MESSAGE_HISTORY'> = [];
        if (!permitted(2048)) missingNativePermissions.push('SEND_MESSAGES');
        if (!permitted(65536)) missingNativePermissions.push('READ_MESSAGE_HISTORY');
        return {
          ok: true,
          value: {
            channelId,
            ...(channel.name ? { name: channel.name } : {}),
            missingNativePermissions,
          },
        };
      } catch (error) {
        return resultError(error);
      }
    },
    authorizationURL(input) {
      try {
        snowflake(input.applicationId);
        if (!/^[A-Za-z0-9_-]{43}$/.test(input.state)) failure('invalid_input');
        if (input.guildId !== undefined) snowflake(input.guildId);
        const url = new URL('https://discord.com/oauth2/authorize');
        url.search = new URLSearchParams({
          client_id: input.applicationId,
          response_type: 'code',
          redirect_uri: redirectUri,
          scope: scopes.join(' '),
          state: input.state,
          integration_type: '0',
          permissions: botPermissions,
          ...(input.guildId ? { guild_id: input.guildId, disable_guild_select: 'true' } : {}),
        }).toString();
        return { ok: true, value: url.toString() };
      } catch (error) {
        return resultError(error);
      }
    },
    identityURL(input) {
      try {
        snowflake(input.applicationId);
        if (!secret.test(input.state) || !secret.test(input.challenge)) failure('invalid_input');
        // No prompt override: a member who never granted identify must be able to consent.
        const url = new URL('https://discord.com/oauth2/authorize');
        url.search = new URLSearchParams({
          client_id: input.applicationId,
          response_type: 'code',
          redirect_uri: redirectUri,
          scope: 'identify',
          state: input.state,
          code_challenge: input.challenge,
          code_challenge_method: 'S256',
        }).toString();
        return { ok: true, value: url.toString() };
      } catch (error) {
        return resultError(error);
      }
    },
    async applicationIcon(input) {
      try {
        snowflake(input.applicationId);
        credential(input.botToken);
        const app = await lookup(
          'application',
          '/applications/@me',
          input.botToken,
          applicationSchema,
          false,
          input.applicationId,
        );
        if (app.id !== input.applicationId) failure('application_changed');
        const avatar = app.bot?.avatar;
        return {
          ok: true,
          value: { ...(app.icon && { icon: app.icon }), ...(avatar && { avatar }) },
        };
      } catch (error) {
        return resultError(error);
      }
    },
    async guildIcon(input) {
      try {
        snowflake(input.applicationId);
        snowflake(input.guildId);
        credential(input.botToken);
        const guild = await lookup(
          'guild',
          `/guilds/${input.guildId}`,
          input.botToken,
          guildIconSchema,
          false,
          input.applicationId,
        );
        if (guild.id !== input.guildId) failure('guild_changed');
        return { ok: true, value: guild.icon ? { icon: guild.icon } : {} };
      } catch (error) {
        return resultError(error);
      }
    },
    async exchangeIdentity(input) {
      try {
        if (input.issuer !== 'https://discord.com') failure('invalid_grant');
        if (!input.code || input.code.length > 2048) failure('invalid_input');
        if (!secret.test(input.verifier)) failure('invalid_input');
        snowflake(input.applicationId);
        credential(input.clientSecret);
        const grant = parse(
          identityGrantSchema,
          await request('/oauth2/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              grant_type: 'authorization_code',
              code: input.code,
              client_id: input.applicationId,
              client_secret: input.clientSecret,
              redirect_uri: redirectUri,
              code_verifier: input.verifier,
            }),
          }),
        );
        credential(grant.access_token);
        if (!grant.scope.split(/\s+/).includes('identify')) failure('invalid_grant');
        const identity = parse(
          identitySchema,
          await request('/oauth2/@me', {
            headers: { Authorization: `Bearer ${grant.access_token}` },
          }),
        );
        // The token must have been issued to this application for this proof, not replayed
        // from another client the same person authorized.
        if (
          identity.application.id !== input.applicationId ||
          !identity.scopes.includes('identify')
        )
          failure('invalid_grant');
        return { ok: true, value: { userId: identity.user.id } };
      } catch (error) {
        return resultError(error);
      }
    },
    async exchangeGuild(input) {
      try {
        if (input.issuer !== 'https://discord.com') failure('invalid_grant');
        if (!input.code || input.code.length > 2048) failure('invalid_input');
        credential(input.clientSecret);
        if (input.expectedGuildId !== undefined) snowflake(input.expectedGuildId);
        const application = await verifiedApplication({
          applicationId: input.application.applicationId,
          botToken: input.botToken,
          expectedBotUserId: input.application.botUserId,
          expectedPublicKey: input.application.publicKey,
          fresh: true,
        });
        const grant = parse(
          grantSchema,
          await request('/oauth2/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              grant_type: 'authorization_code',
              code: input.code,
              client_id: application.applicationId,
              client_secret: input.clientSecret,
              redirect_uri: redirectUri,
            }),
          }),
        );
        credential(grant.access_token);
        const grantedScopes = new Set(grant.scope.split(/\s+/));
        // Discord may report only user scopes here; bot access is verified against the guild below.
        if (!grantedScopes.has('guilds')) failure('invalid_grant');
        if (input.expectedGuildId !== undefined && grant.guild.id !== input.expectedGuildId)
          failure('guild_changed');
        const headers = { Authorization: `Bearer ${grant.access_token}` };
        const authorization = parse(authorizationSchema, await request('/oauth2/@me', { headers }));
        if (
          authorization.application.id !== application.applicationId ||
          !authorization.scopes.includes('guilds')
        )
          failure('invalid_grant');
        // guilds is the only additional scope needed to prove the installer's effective rights.
        const guilds = parse(
          userGuildsSchema,
          await request('/users/@me/guilds?limit=200', { headers }),
        );
        const managed = guilds.find((guild) => guild.id === grant.guild.id);
        if (
          !managed ||
          (!managed.owner &&
            (BigInt(managed.permissions) & manageGuildOrAdministrator) === BigInt(0))
        )
          failure('missing_permissions');
        const guild = await lookup(
          'guild',
          `/guilds/${grant.guild.id}`,
          input.botToken,
          guildIconSchema,
          true,
          application.applicationId,
        );
        if (guild.id !== grant.guild.id) failure('guild_changed');
        // OAuth user tokens and provider payloads never leave this private exchange.
        return {
          ok: true,
          value: {
            application,
            guildId: guild.id,
            guildName: guild.name,
            ...(guild.icon && { guildIcon: guild.icon }),
          },
        };
      } catch (error) {
        return resultError(error);
      }
    },
  };
}
