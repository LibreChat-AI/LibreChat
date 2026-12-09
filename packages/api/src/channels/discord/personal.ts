import { z } from 'zod';
import { getTenantId } from '@librechat/data-schemas';
import type {
  createDiscordApplicationStorage,
  createDiscordBindingStorage,
  createDiscordConsentStorage,
  createDiscordGuildStorage,
} from '@librechat/data-schemas';
import type {
  DiscordPersonalLink,
  ChannelIdentityResult,
  ChannelLinkRevocation,
} from 'librechat-data-provider';
import type { DiscordHttpConfig, createDiscordManagementSettingsReader } from './runtime';
import type { DiscordProviderClient } from './client';
import type { DiscordKeyring } from './keys';
import { mapWithConcurrency } from '~/utils/promise';
import { discordCredentialScope } from './keys';

type Consent = ReturnType<typeof createDiscordConsentStorage>;
type Row = Awaited<ReturnType<Consent['personal']>>[number];

export function createDiscordPersonalLinks(deps: {
  consent: Pick<Consent, 'personal' | 'revoke'>;
  bindings: Pick<ReturnType<typeof createDiscordBindingStorage>, 'read'>;
  guilds: Pick<ReturnType<typeof createDiscordGuildStorage>, 'read'>;
  applications: Pick<ReturnType<typeof createDiscordApplicationStorage>, 'credentials' | 'read'>;
  readSettings: ReturnType<typeof createDiscordManagementSettingsReader>;
  canUse: (userId: string, agentId: string) => Promise<boolean>;
  keys: Pick<DiscordKeyring, 'open'>;
  provider: (config: DiscordHttpConfig) => Pick<DiscordProviderClient, 'inspectChannel'>;
}) {
  async function grant(userId: string, row: Row) {
    const current = await deps.bindings.read(
      {
        applicationId: row.applicationId,
        installationId: row.installationId,
        guildId: row.guildId,
        externalChannelId: row.channelId,
      },
      row.bindingRevision,
    );
    return current && (await deps.canUse(userId, current.agentId));
  }
  function summary(row: Row): DiscordPersonalLink {
    let state: DiscordPersonalLink['state'] = 'unavailable';
    if (row.state === 'revoked') state = 'revoked';
    else if (row.expiresAt.getTime() <= Date.now()) state = 'expired';
    return { provider: 'discord', linkId: 'discord.' + row.linkId, revision: row.revision, state };
  }
  async function credentials(applicationId: string) {
    const app = await deps.applications.credentials(applicationId);
    if (!app) return null;
    let botToken: string;
    try {
      botToken = await deps.keys.open(
        'cred',
        app.encryptedBotToken,
        discordCredentialScope(getTenantId() || undefined, app.applicationId, app.generation),
      );
    } catch {
      // Unreadable stored credentials prevent name lookup; the user can still revoke this row.
      return null;
    }
    return {
      application: {
        applicationId: app.applicationId,
        botUserId: app.botUserId,
        publicKey: app.publicKey,
        name: app.name ?? '',
      },
      revision: app.revision,
      botToken,
    };
  }
  async function project(
    userId: string,
    row: Row,
    provider: Pick<DiscordProviderClient, 'inspectChannel'>,
    load: typeof credentials,
  ): Promise<DiscordPersonalLink> {
    const link = summary(row);
    if (link.state !== 'unavailable') return link;
    if (!(await grant(userId, row))) return link;
    const app = await load(row.applicationId);
    if (!app) return link;
    const verified = await provider.inspectChannel({
      application: app.application,
      guildId: row.guildId,
      channelId: row.channelId,
      memberId: row.actorId,
      botToken: app.botToken,
    });
    if (!verified.ok || !verified.value.name) return link;
    const [guild, current, allowed, settings] = await Promise.all([
      deps.guilds.read(row.applicationId, row.guildId),
      deps.applications.read(row.applicationId),
      grant(userId, row),
      deps.readSettings(),
    ]);
    if (
      !settings.enabled ||
      !allowed ||
      current?.revision !== app.revision ||
      guild?.installationId !== row.installationId ||
      guild.state !== 'active'
    )
      return link;
    return {
      ...link,
      state: row.state === 'active' ? 'active' : 'accepted',
      destination: { guild: guild.name, channel: verified.value.name },
    };
  }
  return {
    async list(userId: string): Promise<DiscordPersonalLink[]> {
      const rows = await deps.consent.personal(userId);
      if (!rows.length) return [];
      const config = await deps.readSettings();
      if (!config.enabled) return rows.map(summary);
      const provider = deps.provider(config);
      const links = new Map<string, { state: Row['state']; view: DiscordPersonalLink }>();
      const applications = new Map<string, ReturnType<typeof credentials>>();
      const load = (id: string) => {
        let pending = applications.get(id);
        if (!pending) {
          pending = credentials(id);
          applications.set(id, pending);
        }
        return pending;
      };
      // Bound provider fan-out per Settings request. Credentials are shared only within this read.
      await mapWithConcurrency(rows, config.personalLookupConcurrency, async (row) => {
        links.set(row.linkId, {
          state: row.state,
          view: await project(userId, row, provider, load),
        });
      });
      // Erasure or self-revocation may complete while Discord is answering permission checks.
      const current = await deps.consent.personal(userId);
      return current.map((row) => {
        const previous = links.get(row.linkId);
        return previous?.view.revision === row.revision &&
          previous.state === row.state &&
          row.expiresAt.getTime() > Date.now()
          ? previous.view
          : summary(row);
      });
    },
    async revoke(
      userId: string,
      linkId: string,
      revision: string,
    ): Promise<ChannelIdentityResult<ChannelLinkRevocation>> {
      const id = z.uuid().safeParse(linkId.slice('discord.'.length));
      if (
        !linkId.startsWith('discord.') ||
        !id.success ||
        !z.uuid().safeParse(revision).success ||
        !(await deps.consent.revoke(userId, id.data, revision))
      )
        return { ok: false, error: { code: 'changed' } };
      return { ok: true, value: { provider: 'discord', linkId, state: 'revoked' } };
    },
  };
}
