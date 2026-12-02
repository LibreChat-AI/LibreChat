import { z } from 'zod';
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
import type { createDiscordManagementSettingsReader } from './runtime';
import type { DiscordProviderClient } from './client';
import { decryptCredential } from '~/crypto/credentials';
import { createDiscordProviderClient } from './client';
import { getOAuthCallbackUrl } from '~/oauth/url';
import { DISCORD_CALLBACK_PATH } from './http';

type Consent = ReturnType<typeof createDiscordConsentStorage>;
type Row = Awaited<ReturnType<Consent['personal']>>[number];

export function createDiscordPersonalLinks(deps: {
  consent: Pick<Consent, 'personal' | 'revoke'>;
  bindings: Pick<ReturnType<typeof createDiscordBindingStorage>, 'read'>;
  guilds: Pick<ReturnType<typeof createDiscordGuildStorage>, 'read'>;
  applications: Pick<ReturnType<typeof createDiscordApplicationStorage>, 'credentials' | 'read'>;
  readSettings: ReturnType<typeof createDiscordManagementSettingsReader>;
  canUse: (userId: string, agentId: string) => Promise<boolean>;
  publicBaseUrl?: string;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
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
  async function project(
    userId: string,
    row: Row,
    provider: DiscordProviderClient | null,
  ): Promise<DiscordPersonalLink> {
    const link: DiscordPersonalLink = {
      provider: 'discord',
      linkId: 'discord.' + row.linkId,
      revision: row.revision,
      state: 'unavailable',
    };
    if (row.state === 'revoked') return { ...link, state: 'revoked' };
    if (row.expiresAt.getTime() <= Date.now()) return { ...link, state: 'expired' };
    if (!provider || !(await grant(userId, row))) return link;
    const app = await deps.applications.credentials(row.applicationId);
    if (!app) return link;
    const verified = await provider.inspectChannel({
      application: { ...app, name: app.name ?? '' },
      guildId: row.guildId,
      channelId: row.channelId,
      memberId: row.actorId,
      botToken: await decryptCredential(app.encryptedBotToken),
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
      const provider = config.enabled
        ? createDiscordProviderClient({
            fetch: deps.fetch,
            config: {
              ...config,
              redirectUri: getOAuthCallbackUrl(
                deps.publicBaseUrl || 'http://localhost:3080',
                DISCORD_CALLBACK_PATH,
              ),
            },
          })
        : null;
      const links: DiscordPersonalLink[] = [];
      for (const row of rows) links.push(await project(userId, row, provider));
      return links;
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
