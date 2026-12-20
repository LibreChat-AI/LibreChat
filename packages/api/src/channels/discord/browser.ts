import { createHash } from 'node:crypto';
import { getTenantId } from '@librechat/data-schemas';
import type {
  DiscordConsentDestination,
  createDiscordConsentStorage,
  createDiscordGuildStorage,
} from '@librechat/data-schemas';
import type { ChannelIdentityResult, DiscordConsentPreview } from 'librechat-data-provider';
import type { createDiscordCommandAuthority } from './commandAuthority';
import type { createDiscordManagementSettingsReader } from './runtime';
import { discordAccountLabel } from './commands';

type Consent = ReturnType<typeof createDiscordConsentStorage>;
type Ticket = NonNullable<Awaited<ReturnType<Consent['ticket']>>>;
type Actor = { userId: string; name?: string | null };
type Located = Pick<
  Ticket,
  | 'applicationId'
  | 'guildId'
  | 'channelId'
  | 'actorId'
  | 'installationId'
  | 'bindingRevision'
  | 'registrationGeneration'
>;
export interface DiscordConsentScope {
  destination: DiscordConsentDestination;
  agentId: string;
  workspaceName?: string;
  channelName?: string;
}
export interface DiscordAcceptedConsent {
  view: DiscordConsentPreview;
  ticketHash: string;
  applicationId: string;
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

/**
 * The live authority behind a consent row for one browser user: the application, installation,
 * binding and registration it was issued under are still current and the user may view the bound
 * agent. Names are returned only together with that authority.
 */
export function createDiscordConsentScope(
  deps: Parameters<typeof createDiscordCommandAuthority>[0] & {
    guilds: Pick<ReturnType<typeof createDiscordGuildStorage>, 'read'>;
    canUse: (userId: string, agentId: string) => Promise<boolean>;
  },
): (row: Located, userId: string) => Promise<DiscordConsentScope | null> {
  return async (row, userId) => {
    const app = await deps.security(row.applicationId);
    if (!app || app.tenantId !== (getTenantId() || undefined)) return null;
    const current = await deps.admission(app, row);
    if (
      !current ||
      current.installationId !== row.installationId ||
      current.bindingRevision !== row.bindingRevision ||
      current.registrationGeneration !== row.registrationGeneration
    )
      return null;
    const [grant, guild] = await Promise.all([
      deps.bindings.read(
        {
          applicationId: row.applicationId,
          guildId: row.guildId,
          installationId: row.installationId,
          externalChannelId: row.channelId,
        },
        row.bindingRevision,
      ),
      deps.guilds.read(row.applicationId, row.guildId),
    ]);
    if (!grant || !(await deps.canUse(userId, grant.agentId))) return null;
    return {
      agentId: grant.agentId,
      destination: {
        applicationId: row.applicationId,
        guildId: row.guildId,
        channelId: row.channelId,
        actorId: row.actorId,
        installationId: row.installationId,
        applicationOwner: current.applicationOwner,
        installationOwner: current.installationOwner,
        bindingRevision: row.bindingRevision,
        registrationGeneration: row.registrationGeneration,
      },
      ...(guild?.installationId === row.installationId && { workspaceName: guild.name }),
      ...(grant.channelName && { channelName: grant.channelName }),
    };
  };
}

/** Browser half of `/link`: shows where the ticket came from and records the user's acceptance. */
export function createDiscordBrowserConsent(deps: {
  consent: Pick<Consent, 'ticket' | 'accept'>;
  scope: ReturnType<typeof createDiscordConsentScope>;
  readSettings: ReturnType<typeof createDiscordManagementSettingsReader>;
  pin: (ticketHash: string, acceptedFrom: string, userId: string) => string;
}): {
  preview: (actor: Actor, token: string) => Promise<ChannelIdentityResult<DiscordConsentPreview>>;
  accept: (
    actor: Actor,
    token: string,
    revision: string,
  ) => Promise<ChannelIdentityResult<DiscordAcceptedConsent>>;
} {
  const invalid = { ok: false, error: { code: 'invalid_ticket' } } as const;
  async function read(actor: Actor, token: string, revision?: string) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const settings = await deps.readSettings();
    if (!settings.enabled) return null;
    const hash = digest(token);
    // Filled by the storage callback; an object keeps TypeScript from narrowing it to null.
    const found: { scope?: DiscordConsentScope | null } = {};
    const permitted = async (row: Ticket) => {
      if (row.userId && row.userId !== actor.userId) return false;
      found.scope = await deps.scope(row, actor.userId);
      return found.scope !== null;
    };
    const label = discordAccountLabel(actor.name, hash);
    const row = revision
      ? await deps.consent.accept(
          { ticketHash: hash, revision, userId: actor.userId, label },
          permitted,
        )
      : await deps.consent.ticket(hash, permitted);
    const names = found.scope;
    if (!row || !names) return null;
    const view: DiscordConsentPreview = {
      provider: 'discord',
      state: row.state === 'active' || row.state === 'accepted' ? row.state : 'pending',
      revision: row.revision,
      expiresAtMs: row.expiresAt.getTime(),
      accountLabel: row.label ?? label,
      scopeType: 'channel',
      authMode: settings.linking.mode,
      ...(names.workspaceName && { workspaceName: names.workspaceName }),
      ...(names.channelName && { channelName: names.channelName }),
      ...(row.actorHandle && { actorHandle: row.actorHandle }),
      // Only the user who accepted is shown the code that the Discord member must type back.
      ...(settings.linking.mode === 'modal_pin' &&
        row.state === 'accepted' &&
        row.userId === actor.userId &&
        row.acceptedFrom && {
          nextStep: 'modal_pin' as const,
          pin: deps.pin(row.ticketHash, row.acceptedFrom, actor.userId),
        }),
    };
    return { view, ticketHash: hash, applicationId: row.applicationId };
  }
  return {
    async preview(actor, token) {
      const result = await read(actor, token);
      return result ? { ok: true, value: result.view } : invalid;
    },
    async accept(actor, token, revision) {
      const result = await read(actor, token, revision);
      return result ? { ok: true, value: result } : invalid;
    },
  };
}
