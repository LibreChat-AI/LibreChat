import { z } from 'zod';
import { createHash, randomUUID } from 'node:crypto';
import { getTenantId, SYSTEM_TENANT_ID } from '@librechat/data-schemas';
import { channelSnowflakeSchema, configureDiscordApplicationSchema } from 'librechat-data-provider';
import type {
  DiscordAgentBindingsPage,
  DiscordRegistrationStatus,
  DiscordApplicationSummary,
  DiscordApplicationsPage,
  DiscordGuildsPage,
  DiscordBindingChange,
  DiscordBindingTarget,
  DiscordBindingStatus,
  ConfigureDiscordApplication,
} from 'librechat-data-provider';
import type {
  createDiscordDirectoryStorage,
  createDiscordBindingStorage,
  createDiscordApplicationStorage,
  createDiscordGuildStorage,
  DiscordInstallStorage,
  DiscordInstallError,
} from '@librechat/data-schemas';
import type { DiscordProviderClient, DiscordProviderError } from './client';
import type { SafeErrorMetadata } from '~/utils/errors';
import type { DiscordKeyring } from './keys';
import { reconcileCommands } from './registration';
import { discordCredentialScope } from './keys';
import { discordOAuthState } from './states';
import { diagnose } from './diagnostics';

type Applications = ReturnType<typeof createDiscordApplicationStorage>;
type Guilds = ReturnType<typeof createDiscordGuildStorage>;
type DiscordGuild = NonNullable<Awaited<ReturnType<Guilds['read']>>>;
export interface DiscordManagementPrincipal {
  id: string;
  tenantId?: string;
}
export interface DiscordManagementSettings {
  enabled: boolean;
  flowLifetimeMs: number;
  applicationClaimTtlMs: number;
  commandRecreationTtlMs: number;
  /** How long a stored server icon stays fresh; 0 disables the lazy refresh. */
  iconRefreshMs?: number;
  /** Apps whose server icons one refresh reads at once; defaults to 2. */
  iconConcurrency?: number;
  /** Rows one removal deletes per batch; the channel storage default when unset. */
  erasureBatchSize?: number;
}
export type DiscordManagementError =
  | DiscordProviderError
  | 'application_unavailable'
  | 'owner_unavailable'
  /** Another manager takes an application over only with a bot token Discord accepts. */
  | 'owner_token_required'
  | 'claim_pending'
  | 'claim_expired'
  | 'changed'
  | DiscordInstallError
  | 'outgoing_share_required'
  | 'binding_changed'
  | 'forbidden'
  | 'not_configured'
  | 'unavailable';
export type DiscordManagementResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: DiscordManagementError } };
export interface DiscordConnectView {
  url: string;
  flowId: string;
  expiresInSeconds: number;
}

/** What the browser sees of a stored application: never its owner or credential internals. */
function summary(app: DiscordApplicationSummary): DiscordApplicationSummary {
  const { applicationId, revision, botUserId, publicKey, name, icon, avatar, healthStatus } = app;
  return {
    applicationId,
    revision,
    botUserId,
    publicKey,
    ...(name !== undefined && { name }),
    ...(icon && { icon }),
    ...(avatar && { avatar }),
    ...(healthStatus && { healthStatus }),
  };
}

export function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
const rawState = /^[A-Za-z0-9_-]{43}$/;
const stateId = /^[a-f\d]{64}$/;
const installationId = z.uuid();
const failure = (
  code: DiscordManagementError,
): { ok: false; error: { code: DiscordManagementError } } => ({ ok: false, error: { code } });
function validSession(value: string): boolean {
  return typeof value === 'string' && value.length >= 32 && value.length <= 4096;
}

/**
 * sessionBinding comes only from trusted authenticated-session middleware, never JSON/query fields.
 * canManage must check the active same-tenant user and ACCESS_ADMIN plus MANAGE_AGENTS capabilities.
 * The HTTP host supplies JWT, same-origin writes and existing OAuth CSRF/session cookie validation.
 */
export function createDiscordManagementService(deps: {
  directory: ReturnType<typeof createDiscordDirectoryStorage>;
  pageSize: number;
  bindings: ReturnType<typeof createDiscordBindingStorage>;
  canShare: (principal: DiscordManagementPrincipal, agentId: string) => Promise<boolean | null>;
  applications: Applications;
  guilds: Guilds;
  states: DiscordInstallStorage;
  provider: DiscordProviderClient;
  canManage: (principal: DiscordManagementPrincipal) => Promise<boolean>;
  settings: () => Promise<DiscordManagementSettings>;
  keys: Pick<DiscordKeyring, 'seal' | 'open' | 'fresh'>;
  now?: () => number;
  logError?: (metadata: SafeErrorMetadata) => void;
}) {
  const now = deps.now ?? Date.now;
  const scope = (app: { applicationId: string; generation: string }) =>
    discordCredentialScope(getTenantId() || undefined, app.applicationId, app.generation);
  const open = (value: string, app: { applicationId: string; generation: string }) =>
    deps.keys.open('cred', value, scope(app));
  async function authorized(principal: DiscordManagementPrincipal): Promise<boolean> {
    const tenantId = getTenantId();
    return Boolean(
      principal.id &&
        tenantId !== SYSTEM_TENANT_ID &&
        (tenantId || undefined) === (principal.tenantId || undefined) &&
        (await deps.canManage(principal)),
    );
  }
  async function settings(): Promise<DiscordManagementSettings> {
    const value = await deps.settings();
    if (
      !Number.isSafeInteger(value.flowLifetimeMs) ||
      value.flowLifetimeMs < 1 ||
      !Number.isFinite(new Date(now() + value.flowLifetimeMs).getTime())
    )
      throw new TypeError('Invalid Discord authorization lifetime');
    return value;
  }
  async function protect<T>(
    work: () => Promise<DiscordManagementResult<T>>,
  ): Promise<DiscordManagementResult<T>> {
    try {
      return await work();
    } catch (error) {
      deps.logError?.(diagnose(error));
      return failure('unavailable');
    }
  }
  /** The refresh window and pool size, or null while Discord or the refresh is off. */
  async function iconPolicy(): Promise<{ window: number; lanes: number } | null> {
    const config = await settings();
    const window = config.iconRefreshMs ?? 0;
    if (!config.enabled || window <= 0) return null;
    return { window, lanes: config.iconConcurrency ?? 2 };
  }
  /** Runs `work` over `items`, `lanes` at a time. */
  async function pool<T>(items: T[], lanes: number, work: (item: T) => Promise<void>) {
    const queue = [...items];
    const worker = async () => {
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) await work(next);
    };
    await Promise.all(Array.from({ length: Math.min(lanes, queue.length) }, worker));
  }
  /**
   * Re-reads stale or missing server icons and app images, best effort. Each read is claimed
   * first, so a record is read at most once per window whatever the outcome; an app whose token
   * is flagged invalid is skipped, and a refused or rate-limited read stops that app's batch.
   */
  async function refreshGuildIcons(page: Array<{ installationId: string; state: string }>) {
    const policy = await iconPolicy();
    if (!policy) return;
    const ids = page.filter((guild) => guild.state === 'active').map((g) => g.installationId);
    const stale = await deps.guilds.stale(ids, new Date(now() - policy.window));
    const byApp = new Map<string, typeof stale>();
    for (const guild of stale) {
      byApp.set(guild.applicationId, [...(byApp.get(guild.applicationId) ?? []), guild]);
    }
    await pool([...byApp.entries()], policy.lanes, async ([applicationId, guilds]) => {
      const app = await deps.applications.credentials(applicationId);
      if (!app || app.healthStatus === 'token_invalid') return;
      const botToken = await open(app.encryptedBotToken, app);
      for (const guild of guilds) {
        const at = new Date(now());
        const before = new Date(at.getTime() - policy.window);
        if (!(await deps.guilds.claimIcon(guild.installationId, before, at))) continue;
        const read = await deps.provider.guildIcon({
          applicationId,
          guildId: guild.guildId,
          botToken,
        });
        if (!read.ok) {
          if (['provider_refused', 'rate_limited'].includes(read.error.code)) return;
          continue;
        }
        await deps.guilds.storeIcon(guild.installationId, at, read.value.icon);
      }
    });
  }
  async function refreshAppIcons(page: Array<{ applicationId: string }>) {
    const policy = await iconPolicy();
    if (!policy) return;
    const stale = await deps.applications.staleIcons(
      page.map((app) => app.applicationId),
      new Date(now() - policy.window),
    );
    await pool(stale, policy.lanes, async (applicationId) => {
      const at = new Date(now());
      const before = new Date(at.getTime() - policy.window);
      if (!(await deps.applications.claimIcon(applicationId, before, at))) return;
      const app = await deps.applications.credentials(applicationId);
      if (!app || app.healthStatus === 'token_invalid') return;
      const botToken = await open(app.encryptedBotToken, app);
      const read = await deps.provider.applicationIcon({ applicationId, botToken });
      if (read.ok) await deps.applications.storeIcon(applicationId, at, read.value);
    });
  }
  /** Saves the images a verified read returned; they are decoration, so a failure is logged. */
  async function images(applicationId: string, read: { icon?: string; avatar?: string }) {
    try {
      await deps.applications.storeIcon(applicationId, new Date(now()), read, false);
    } catch (error) {
      deps.logError?.(diagnose(error));
    }
  }
  async function allowed(principal: DiscordManagementPrincipal, agentId: string) {
    return (await authorized(principal)) && (await deps.canShare(principal, agentId));
  }
  async function target(input: DiscordBindingTarget) {
    const guild = await deps.guilds.identify(input.installationId);
    if (!guild) return null;
    return {
      guild,
      destination: {
        applicationId: guild.applicationId,
        guildId: guild.guildId,
        installationId: guild.installationId,
        externalChannelId: input.externalChannelId,
      },
    };
  }
  return {
    commands(
      principal: DiscordManagementPrincipal,
      applicationId: string,
      revision: string,
      write: boolean,
    ): Promise<DiscordManagementResult<DiscordRegistrationStatus>> {
      return protect(async () => {
        if (!(await authorized(principal))) return failure('forbidden');
        const config = await settings();
        if (!config.enabled) return failure('not_configured');
        const application = await deps.applications.credentials(applicationId);
        if (!application || application.revision !== revision) return failure('changed');
        return reconcileCommands({
          storage: deps.applications,
          provider: deps.provider,
          applicationId,
          revision,
          write,
          botToken: await open(application.encryptedBotToken, application),
          ttl: config.commandRecreationTtlMs,
          allowed: async () => {
            const [actor, policy, current] = await Promise.all([
              authorized(principal),
              settings(),
              deps.applications.read(applicationId),
            ]);
            return actor && policy.enabled && current?.revision === revision;
          },
        });
      });
    },
    agentBindings(
      principal: DiscordManagementPrincipal,
      agentId: string,
      cursor?: string,
    ): Promise<DiscordManagementResult<DiscordAgentBindingsPage>> {
      return protect(async () => {
        if (!(await allowed(principal, agentId))) return failure('forbidden');
        const page = await deps.bindings.list(agentId, deps.pageSize, cursor);
        if (!(await allowed(principal, agentId))) return failure('forbidden');
        return { ok: true, value: page };
      });
    },
    binding(
      principal: DiscordManagementPrincipal,
      agentId: string,
      input: DiscordBindingTarget,
      inspect = false,
    ): Promise<DiscordManagementResult<DiscordBindingStatus>> {
      return protect(async () => {
        if (!(await allowed(principal, agentId))) return failure('forbidden');
        const found = await target(input);
        if (!found) return failure('installation_changed');
        const revision = await deps.bindings.revision(found.destination);
        const grant = revision ? await deps.bindings.read(found.destination, revision) : null;
        const outgoing =
          grant && grant.agentId !== agentId ? await deps.canShare(principal, grant.agentId) : null;
        let inspection: DiscordBindingStatus['inspection'];
        if (inspect) {
          const app = await deps.applications.credentials(found.guild.applicationId);
          if (!app) return failure('application_changed');
          const active = found.guild.state === 'active' && (await settings()).enabled;
          let canAssign = false;
          if (active && outgoing !== false && grant?.agentId !== agentId) {
            const checked = await deps.provider.inspectChannel({
              application: { ...app, name: app.name ?? '' },
              guildId: found.guild.guildId,
              channelId: input.externalChannelId,
              botToken: await open(app.encryptedBotToken, app),
            });
            if (!(await allowed(principal, agentId))) return failure('forbidden');
            if (
              !checked.ok &&
              checked.error.code !== 'missing_permissions' &&
              checked.error.code !== 'unsupported_channel' &&
              checked.error.code !== 'guild_changed' &&
              checked.error.code !== 'provider_refused'
            )
              return failure(checked.error.code);
            canAssign = checked.ok;
          } else if (!(await allowed(principal, agentId))) {
            return failure('forbidden');
          }
          inspection = {
            applicationRevision: app.revision,
            installationRevision: found.guild.revision,
            canAssign,
          };
        }
        return {
          ok: true,
          value: {
            ...(inspection && { inspection }),
            revision: revision ?? undefined,
            occupied: Boolean(grant && (grant.agentId === agentId || outgoing !== null)),
            assignedToThisAgent: grant?.agentId === agentId,
          },
        };
      });
    },
    changeBinding(
      principal: DiscordManagementPrincipal,
      agentId: string,
      input: DiscordBindingChange,
      remove: boolean,
    ): Promise<DiscordManagementResult<{ revision: string }>> {
      return protect(async () => {
        if (!(await allowed(principal, agentId))) return failure('forbidden');
        const found = await target(input);
        if (!found || found.guild.revision !== input.installationRevision)
          return failure('installation_changed');
        const { guild, destination } = found;
        const app = await deps.applications.credentials(guild.applicationId);
        if (!app || app.revision !== input.applicationRevision)
          return failure('application_changed');
        if (remove) {
          if (!input.expectedRevision || !installationId.safeParse(input.expectedRevision).success)
            return failure('binding_changed');
          const grant = await deps.bindings.recorded(destination, input.expectedRevision);
          if (grant?.agentId !== agentId) return failure('binding_changed');
          if (!(await allowed(principal, agentId))) return failure('forbidden');
          const result = await deps.bindings.remove({
            ...destination,
            expectedRevision: input.expectedRevision,
            operationId: randomUUID(),
          });
          return result.ok
            ? { ok: true, value: { revision: result.revision } }
            : failure(result.code);
        }
        if (!(await settings()).enabled) return failure('not_configured');
        if (guild.state !== 'active') return failure('installation_changed');
        const checked = await deps.provider.inspectChannel({
          application: { ...app, name: app.name ?? '' },
          guildId: guild.guildId,
          channelId: input.externalChannelId,
          botToken: await open(app.encryptedBotToken, app),
          fresh: true,
        });
        if (!checked.ok) return failure(checked.error.code);
        if (!(await allowed(principal, agentId))) return failure('forbidden');
        const config = await settings();
        if (!config.enabled) return failure('not_configured');
        const observed = await deps.bindings.revision(destination);
        if (input.expectedRevision && input.expectedRevision !== observed)
          return failure('binding_changed');
        if (observed) {
          const outgoing = await deps.bindings.read(destination, observed);
          const outgoingShare =
            outgoing && outgoing.agentId !== agentId
              ? await deps.canShare(principal, outgoing.agentId)
              : null;
          if (outgoingShare === false) return failure('outgoing_share_required');
          if (
            outgoing &&
            (outgoing.agentId === agentId || outgoingShare !== null) &&
            !input.expectedRevision
          )
            return failure('binding_changed');
        }
        const assignment = {
          ...destination,
          agentId,
          actorId: principal.id,
          applicationRevision: app.revision,
          installationRevision: guild.revision,
          ...(checked.value.name ? { channelName: checked.value.name } : {}),
          operationId: randomUUID(),
        };
        const result = await deps.bindings.assign({
          ...assignment,
          expectedRevision: observed ?? undefined,
          claimTtlMs: config.applicationClaimTtlMs,
        });
        return result.ok
          ? { ok: true, value: { revision: result.revision } }
          : failure(result.code);
      });
    },
    applications(
      principal: DiscordManagementPrincipal,
      cursor?: string,
    ): Promise<DiscordManagementResult<Omit<DiscordApplicationsPage, 'setup'>>> {
      return protect(async () => {
        if (!(await authorized(principal))) return failure('forbidden');
        const page = await deps.directory.applications(cursor, deps.pageSize);
        void refreshAppIcons(page.items).catch((error) => deps.logError?.(diagnose(error)));
        return { ok: true, value: { applications: page.items, next: page.next } };
      });
    },
    guilds(
      principal: DiscordManagementPrincipal,
      cursor?: string,
    ): Promise<DiscordManagementResult<DiscordGuildsPage>> {
      return protect(async () => {
        if (!(await authorized(principal))) return failure('forbidden');
        const page = await deps.directory.guilds(cursor, deps.pageSize);
        // Icons are decoration: the page never waits on Discord for them.
        void refreshGuildIcons(page.items).catch((error) => deps.logError?.(diagnose(error)));
        return { ok: true, value: { guilds: page.items, next: page.next } };
      });
    },
    disconnect(
      principal: DiscordManagementPrincipal,
      installationId: string,
      revision: string,
    ): Promise<DiscordManagementResult<DiscordGuild>> {
      return protect(async () => {
        if (!(await authorized(principal))) return failure('forbidden');
        const guild = await deps.guilds.identify(installationId);
        if (!guild) return failure('installation_changed');
        if (!(await authorized(principal))) return failure('forbidden');
        const result = await deps.guilds.disconnect(
          guild.applicationId,
          guild.guildId,
          revision,
          randomUUID(),
        );
        return result.ok ? { ok: true, value: result.guild } : failure(result.code);
      });
    },
    remove(
      principal: DiscordManagementPrincipal,
      applicationId: string,
      revision: string,
    ): Promise<DiscordManagementResult<{ applicationId: string }>> {
      return protect(async () => {
        if (!(await authorized(principal))) return failure('forbidden');
        const { erasureBatchSize } = await settings();
        const result = await deps.applications.remove(applicationId, revision, {
          erasureBatchSize,
        });
        return result.ok ? { ok: true, value: { applicationId } } : failure(result.code);
      });
    },
    configure(
      principal: DiscordManagementPrincipal,
      input: ConfigureDiscordApplication,
    ): Promise<DiscordManagementResult<DiscordApplicationSummary>> {
      return protect(async () => {
        if (!(await authorized(principal))) return failure('forbidden');
        if (!(await settings()).enabled) return failure('not_configured');
        const parsed = configureDiscordApplicationSchema.safeParse(input);
        if (!parsed.success) return failure('invalid_input');
        const data = parsed.data;
        const current = await deps.applications.credentials(data.applicationId);
        if (
          current ? current.revision !== data.expectedRevision : data.expectedRevision !== undefined
        )
          return failure('application_changed');
        // Saving as a manager who does not own it takes the application over, which needs the bot
        // token itself rather than the stored one.
        const transfer = current != null && current.createdBy !== principal.id;
        if (transfer && !data.botToken) return failure('owner_token_required');
        const botToken =
          data.botToken ?? (current ? await open(current.encryptedBotToken, current) : '');
        if (!(await authorized(principal))) return failure('forbidden');
        if (!(await settings()).enabled) return failure('not_configured');
        const verified = await deps.provider.verifyApplication({
          applicationId: data.applicationId,
          botToken,
          ...(current ? { expectedBotUserId: current.botUserId } : {}),
          fresh: true,
        });
        if (!(await authorized(principal))) return failure('forbidden');
        if (!(await settings()).enabled) return failure('not_configured');
        if (!verified.ok) return verified;
        // A first publication or a transfer becomes its own generation, so the envelope can be
        // bound to it before the record changes. A kept credential is sealed again.
        const operationId = randomUUID();
        const bound = scope({
          applicationId: data.applicationId,
          generation: transfer ? operationId : (current?.generation ?? operationId),
        });
        const sealed = async (next: string | undefined, stored: string | undefined) => {
          if (next) return deps.keys.seal('cred', next, bound);
          if (!stored || !current || (!transfer && deps.keys.fresh(stored))) return stored;
          return deps.keys.seal('cred', await open(stored, current), bound);
        };
        const [encryptedBot, encryptedSecret] = await Promise.all([
          sealed(data.botToken, current?.encryptedBotToken),
          sealed(data.clientSecret, current?.encryptedClientSecret),
        ]);
        if (!(await authorized(principal))) return failure('forbidden');
        const config = await settings();
        if (!config.enabled) return failure('not_configured');
        if (!encryptedBot || !encryptedSecret) return failure('invalid_input');
        // Saving without new secrets for the same verified application only re-seals the stored
        // envelopes (a key rotation), so commands, admission and consent keep the revision. A
        // takeover still moving rows goes through a full save, which finishes it.
        if (
          current &&
          !transfer &&
          !current.moving &&
          !data.botToken &&
          !data.clientSecret &&
          (data.name ?? verified.value.name) === current.name &&
          verified.value.publicKey === current.publicKey &&
          verified.value.botUserId === current.botUserId
        ) {
          if (
            encryptedBot === current.encryptedBotToken &&
            encryptedSecret === current.encryptedClientSecret
          ) {
            await images(current.applicationId, verified.value);
            return { ok: true, value: summary(current) };
          }
          const resealed = await deps.applications.reseal({
            applicationId: current.applicationId,
            revision: current.revision,
            stored: current,
            sealed: { encryptedBotToken: encryptedBot, encryptedClientSecret: encryptedSecret },
          });
          if (!resealed.ok) return failure('application_changed');
          await images(current.applicationId, verified.value);
          return { ok: true, value: summary(resealed.application) };
        }
        const write = await deps.applications.configure({
          actorId: principal.id,
          applicationId: verified.value.applicationId,
          expectedRevision: data.expectedRevision,
          operationId,
          claimTtlMs: config.applicationClaimTtlMs,
          credentials: {
            name: data.name ?? verified.value.name,
            publicKey: verified.value.publicKey,
            botUserId: verified.value.botUserId,
            encryptedBotToken: encryptedBot,
            encryptedClientSecret: encryptedSecret,
          },
        });
        if (!write.ok) return failure(write.code);
        await images(write.application.applicationId, verified.value);
        return { ok: true, value: summary(write.application) };
      });
    },
    start(
      principal: DiscordManagementPrincipal,
      input: { applicationId: string; installationId?: string },
      sessionBinding: string,
    ): Promise<DiscordManagementResult<DiscordConnectView>> {
      return protect(async () => {
        if (!(await authorized(principal))) return failure('forbidden');
        const config = await settings();
        if (!config.enabled) return failure('not_configured');
        if (
          !validSession(sessionBinding) ||
          !channelSnowflakeSchema.safeParse(input.applicationId).success ||
          (input.installationId !== undefined &&
            !installationId.safeParse(input.installationId).success)
        )
          return failure('invalid_input');
        const application = await deps.applications.read(input.applicationId);
        if (!application) return failure('application_unavailable');
        const guild = input.installationId
          ? await deps.guilds.identify(input.installationId)
          : null;
        if (input.installationId && (!guild || guild.applicationId !== input.applicationId))
          return failure('installation_changed');
        const state = discordOAuthState('install');
        const url = deps.provider.authorizationURL({
          applicationId: application.applicationId,
          state,
          ...(guild ? { guildId: guild.guildId } : {}),
        });
        if (!url.ok) return url;
        const saved = await deps.states.start({
          stateHash: digest(state),
          sessionHash: digest(sessionBinding),
          userId: principal.id,
          applicationId: application.applicationId,
          applicationRevision: application.revision,
          expiresAt: new Date(now() + config.flowLifetimeMs),
          ...(guild
            ? { installationId: guild.installationId, installationRevision: guild.revision }
            : {}),
        });
        if (!saved.ok) return saved;
        return {
          ok: true,
          value: {
            url: url.value,
            flowId: saved.value.stateHash,
            expiresInSeconds: Math.ceil(config.flowLifetimeMs / 1000),
          },
        };
      });
    },
    finish(
      principal: DiscordManagementPrincipal,
      input: { state: string; code: string; issuer: string },
      sessionBinding: string,
    ): Promise<DiscordManagementResult<DiscordGuild>> {
      return protect(async () => {
        if (!(await authorized(principal))) return failure('forbidden');
        if (!(await settings()).enabled) return failure('not_configured');
        if (!rawState.test(input.state) || !validSession(sessionBinding))
          return failure('invalid_state');
        // A consumed flow stays consumed on refused grants, changed permissions and network failure.
        const consumed = await deps.states.consume({
          stateHash: digest(input.state),
          sessionHash: digest(sessionBinding),
          userId: principal.id,
          now: new Date(now()),
        });
        if (!consumed.ok) return consumed;
        const flow = consumed.value;
        const application = await deps.applications.credentials(flow.applicationId);
        if (!application || application.revision !== flow.applicationRevision)
          return failure('application_changed');
        const [botToken, clientSecret] = await Promise.all([
          open(application.encryptedBotToken, application),
          open(application.encryptedClientSecret, application),
        ]);
        if (!(await authorized(principal))) return failure('forbidden');
        if (!(await settings()).enabled) return failure('not_configured');
        const verified = await deps.provider.exchangeGuild({
          application: {
            applicationId: application.applicationId,
            botUserId: application.botUserId,
            publicKey: application.publicKey,
            name: application.name ?? '',
          },
          botToken,
          clientSecret,
          code: input.code,
          issuer: input.issuer,
          ...(flow.guildId ? { expectedGuildId: flow.guildId } : {}),
        });
        if (!(await authorized(principal))) return failure('forbidden');
        const config = await settings();
        if (!config.enabled) return failure('not_configured');
        if (!verified.ok) return verified;
        const write = await deps.guilds.connect({
          actorId: principal.id,
          applicationId: flow.applicationId,
          applicationRevision: flow.applicationRevision,
          guildId: verified.value.guildId,
          name: verified.value.guildName,
          ...(verified.value.guildIcon && { icon: verified.value.guildIcon }),
          expectedRevision: flow.installationRevision,
          operationId: randomUUID(),
          claimTtlMs: config.applicationClaimTtlMs,
        });
        return write.ok ? { ok: true, value: write.guild } : failure(write.code);
      });
    },
    cancel(
      principal: DiscordManagementPrincipal,
      flowId: string,
      sessionBinding: string,
    ): Promise<DiscordManagementResult<boolean>> {
      return protect(async () => {
        if (!(await authorized(principal))) return failure('forbidden');
        if (!stateId.test(flowId) || !validSession(sessionBinding)) return failure('invalid_state');
        await deps.states.cancel({
          stateHash: flowId,
          sessionHash: digest(sessionBinding),
          userId: principal.id,
        });
        return { ok: true, value: true };
      });
    },
  };
}
export type DiscordManagementService = ReturnType<typeof createDiscordManagementService>;
