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
  ChannelLinkReason,
  ChannelProviderLink,
  ChannelIdentityResult,
  ChannelLinkRevocation,
} from 'librechat-data-provider';
import type { DiscordHttpConfig, createDiscordManagementSettingsReader } from './runtime';
import type { ChannelLinkAdapter } from '../links/types';
import type { DiscordProviderClient } from './client';
import type { DiscordKeyring } from './keys';
import { linkCursor, summarize } from '../links/types';
import { mapWithConcurrency } from '~/utils/promise';
import { discordCredentialScope } from './keys';

type Consent = ReturnType<typeof createDiscordConsentStorage>;
type Row = Awaited<ReturnType<Consent['personal']>>[number];

type Projection = {
  state: 'accepted' | 'active' | 'unavailable' | 'revoked' | 'expired';
  reason?: ChannelLinkReason;
  destination?: { guild: string; channel: string };
};

function stored(row: Row, reason: ChannelLinkReason = 'unknown'): Projection {
  if (row.state === 'revoked') return { state: 'revoked' };
  if (row.expiresAt.getTime() <= Date.now()) return { state: 'expired' };
  return { state: 'unavailable', reason };
}

function legacy(row: Row, projection: Projection): DiscordPersonalLink {
  return {
    provider: 'discord',
    linkId: 'discord.' + row.linkId,
    revision: row.revision,
    state: projection.state,
    ...(projection.destination && { destination: projection.destination }),
  };
}

function item(row: Row, projection: Projection): ChannelProviderLink {
  const base = {
    linkId: row.linkId,
    revision: row.revision,
    scopeType: 'channel' as const,
    expiresAtMs: row.expiresAt.getTime(),
    ...(row.state !== 'revoked' && row.actorHandle && { actorHandle: row.actorHandle }),
    ...(projection.destination && {
      workspaceName: projection.destination.guild,
      channelName: projection.destination.channel,
    }),
  };
  if (projection.state === 'revoked' || projection.state === 'expired')
    return { ...base, state: projection.state };
  if (projection.state === 'accepted')
    return { ...base, state: 'pending', reason: 'awaiting_confirmation' };
  if (projection.state === 'active') return { ...base, state: 'active' };
  return { ...base, state: 'unavailable', reason: projection.reason ?? 'unknown' };
}

export function createDiscordPersonalLinks(deps: {
  consent: Pick<
    Consent,
    'personal' | 'page' | 'tally' | 'live' | 'revocable' | 'revoke' | 'revokeMany'
  >;
  bindings: Pick<ReturnType<typeof createDiscordBindingStorage>, 'read'>;
  guilds: Pick<ReturnType<typeof createDiscordGuildStorage>, 'read'>;
  applications: Pick<ReturnType<typeof createDiscordApplicationStorage>, 'credentials' | 'read'>;
  readSettings: ReturnType<typeof createDiscordManagementSettingsReader>;
  canUse: (userId: string, agentId: string) => Promise<boolean>;
  keys: Pick<DiscordKeyring, 'open'>;
  provider: (config: DiscordHttpConfig) => Pick<DiscordProviderClient, 'inspectChannel'>;
}): {
  links: ChannelLinkAdapter;
  list(userId: string): Promise<DiscordPersonalLink[]>;
  revoke(
    userId: string,
    linkId: string,
    revision: string,
  ): Promise<ChannelIdentityResult<ChannelLinkRevocation>>;
} {
  const read = (row: Row) =>
    deps.bindings.read(
      {
        applicationId: row.applicationId,
        installationId: row.installationId,
        guildId: row.guildId,
        externalChannelId: row.channelId,
      },
      row.bindingRevision,
    );
  /** Reads shared by every row of one Settings request, each made at most once. */
  function page(userId: string) {
    const once = <T>(map: Map<string, Promise<T>>, key: string, load: () => Promise<T>) => {
      let pending = map.get(key);
      if (!pending) {
        pending = load();
        map.set(key, pending);
      }
      return pending;
    };
    const bindings = new Map<string, ReturnType<typeof read>>();
    const guilds = new Map<string, ReturnType<typeof deps.guilds.read>>();
    const access = new Map<string, Promise<boolean>>();
    const applications = new Map<string, ReturnType<typeof deps.applications.read>>();
    return {
      binding: (row: Row) =>
        once(
          bindings,
          JSON.stringify([
            row.applicationId,
            row.installationId,
            row.guildId,
            row.channelId,
            row.bindingRevision,
          ]),
          () => read(row),
        ),
      guild: (row: Row) =>
        once(guilds, row.applicationId + '/' + row.guildId, () =>
          deps.guilds.read(row.applicationId, row.guildId),
        ),
      access: (agentId: string) => once(access, agentId, () => deps.canUse(userId, agentId)),
      application: (applicationId: string) =>
        once(applications, applicationId, () => deps.applications.read(applicationId)),
    };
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
      healthStatus: app.healthStatus,
      revision: app.revision,
      botToken,
    };
  }
  /** Decrypted credentials per application, each loaded at most once per request. */
  function loader() {
    const applications = new Map<string, ReturnType<typeof credentials>>();
    return (id: string) => {
      let pending = applications.get(id);
      if (!pending) {
        pending = credentials(id);
        applications.set(id, pending);
      }
      return pending;
    };
  }
  /**
   * The database half of the page's health rule, shared by the page, its recheck and the summary:
   * why a live row is unusable, or undefined when its server, binding and agent access hold.
   */
  async function unusable(
    row: Row,
    reads: ReturnType<typeof page>,
  ): Promise<ChannelLinkReason | undefined> {
    const [binding, guild] = await Promise.all([reads.binding(row), reads.guild(row)]);
    // A disconnected server is reported before a moved binding or lost access.
    if (guild?.installationId !== row.installationId || guild.state !== 'active')
      return 'server_disconnected';
    if (!binding) return 'binding_changed';
    if (!(await reads.access(binding.agentId))) return 'access_revoked';
    return undefined;
  }
  async function project(
    row: Row,
    provider: Pick<DiscordProviderClient, 'inspectChannel'>,
    load: typeof credentials,
    reads: ReturnType<typeof page>,
  ): Promise<Projection> {
    const link = stored(row);
    if (link.state !== 'unavailable') return link;
    const reason = await unusable(row, reads);
    if (reason) return { ...link, reason };
    const guild = await reads.guild(row);
    if (!guild) return link;
    const app = await load(row.applicationId);
    if (!app) return link;
    const verified = await provider.inspectChannel({
      application: app.application,
      guildId: row.guildId,
      channelId: row.channelId,
      memberId: row.actorId,
      botToken: app.botToken,
      fresh: app.healthStatus === 'token_invalid',
    });
    if (!verified.ok || !verified.value.name) return link;
    return {
      state: row.state === 'active' ? 'active' : 'accepted',
      destination: { guild: guild.name, channel: verified.value.name },
    };
  }
  /** Resolves names only for `rows`, then keeps a projection only if the row is unchanged on reread. */
  async function resolve(
    userId: string,
    rows: Row[],
    reread: () => Promise<Row[]>,
  ): Promise<Array<{ row: Row; projection: Projection }>> {
    if (!rows.length) return [];
    const config = await deps.readSettings();
    if (!config.enabled)
      return rows.map((row) => ({ row, projection: stored(row, 'provider_disabled') }));
    const provider = deps.provider(config);
    const reads = page(userId);
    const links = new Map<string, { row: Row; projection: Projection }>();
    const load = loader();
    // Bound provider fan-out per Settings request. Credentials are shared only within this read.
    await mapWithConcurrency(rows, config.personalLookupConcurrency, async (row) => {
      links.set(row.linkId, { row, projection: await project(row, provider, load, reads) });
    });
    // Authority can change while Discord answers: named rows are checked again, once per
    // binding, guild, agent and application of this page.
    const again = page(userId);
    const settings = await deps.readSettings();
    await Promise.all(
      [...links.values()].map(async (entry) => {
        if (!entry.projection.destination) return;
        const { row } = entry;
        const [application, loaded] = await Promise.all([
          again.application(row.applicationId),
          load(row.applicationId),
        ]);
        let reason: ChannelLinkReason | undefined;
        if (!settings.enabled) reason = 'provider_disabled';
        else reason = await unusable(row, again);
        if (
          !reason &&
          (application?.healthStatus === 'token_invalid' ||
            application?.revision !== loaded?.revision)
        )
          reason = 'unknown';
        if (reason) entry.projection = stored(row, reason);
      }),
    );
    // Erasure or self-revocation may complete while Discord is answering permission checks. Only
    // rows of the first read are shown: one a deletion pulled forward belongs to the next page.
    const current = await reread();
    return current.flatMap((row) => {
      const previous = links.get(row.linkId);
      if (!previous) return [];
      return previous.row.revision === row.revision &&
        previous.row.state === row.state &&
        row.expiresAt.getTime() > Date.now()
        ? [{ row, projection: previous.projection }]
        : [{ row, projection: stored(row) }];
    });
  }
  const links: ChannelLinkAdapter = {
    provider: 'discord',
    /**
     * Stored counts, plus the live rows the page's own health rule rejects before it would ask
     * Discord. Up to `cap` live rows are checked in pages of `limit`, each binding, guild, agent
     * and application read once; rows past the cap are unchecked and count as needing attention.
     */
    async summary(principal, limit, cap) {
      const [config, counts] = await Promise.all([
        deps.readSettings(),
        deps.consent.tally(principal.userId),
      ]);
      const reads = page(principal.userId);
      const load = loader();
      // Everything the page checks before asking Discord, including readable credentials.
      const check = async (row: Row) => {
        const reason = await unusable(row, reads);
        if (reason) return reason;
        const app = await load(row.applicationId);
        return app && !app.healthStatus ? undefined : 'unknown';
      };
      let seen = 0;
      let rejected = 0;
      let after: string | undefined;
      while (seen < Math.min(counts.active, cap)) {
        const { rows, next } = await deps.consent.live(principal.userId, {
          after,
          limit: Math.min(limit, cap - seen),
        });
        if (!rows.length) break;
        seen += rows.length;
        // A disabled deployment shows every live link as unavailable.
        const reasons = config.enabled
          ? await mapWithConcurrency(rows, config.personalLookupConcurrency, check)
          : rows.map(() => 'provider_disabled');
        rejected += reasons.filter(Boolean).length;
        if (!next) break;
        after = next;
      }
      return summarize('discord', {
        ...counts,
        attention: counts.attention + rejected + Math.max(0, counts.active - seen),
      });
    },
    async page(principal, cursor, limit) {
      if (cursor !== undefined && !linkCursor.test(cursor))
        return { ok: false, error: { code: 'invalid_input' } };
      const first = await deps.consent.page(principal.userId, { after: cursor, limit });
      const rows = await resolve(
        principal.userId,
        first.rows,
        async () => (await deps.consent.page(principal.userId, { after: cursor, limit })).rows,
      );
      return {
        ok: true,
        value: {
          provider: 'discord',
          items: rows.map(({ row, projection }) => item(row, projection)),
          nextCursor: first.next,
        },
      };
    },
    async revoke(principal, linkId, revision) {
      if (!z.uuid().safeParse(linkId).success || !z.uuid().safeParse(revision).success)
        return { ok: false, error: { code: 'invalid_input' } };
      const next = await deps.consent.revoke(principal.userId, linkId, revision);
      if (!next) return { ok: false, error: { code: 'changed' } };
      return { ok: true, value: { provider: 'discord', linkId, state: 'revoked', revision: next } };
    },
    /**
     * Reads the whole revocable snapshot first, confirms its size, then revokes exactly those
     * (id, revision) pairs in batches of `limit`. Nothing is read after the first write, so rows
     * created or renewed meanwhile are never matched.
     */
    async revokeAll(principal, expectedActiveCount, limit, cap) {
      const rows: Array<{ id: string; revision: string; state: string }> = [];
      for (;;) {
        const batch = await deps.consent.revocable(
          principal.userId,
          limit,
          rows[rows.length - 1]?.id,
        );
        rows.push(...batch);
        if (rows.length > cap) return { ok: false, error: { code: 'unavailable' } };
        if (batch.length < limit) break;
      }
      // The count the member confirmed covers active links; approvals still being saved or
      // awaiting their confirmation in Discord go with them, so none can complete afterwards.
      const activeCount = rows.filter((row) => row.state === 'active').length;
      if (activeCount !== expectedActiveCount)
        return { ok: false, error: { code: 'changed', activeCount } };
      let revokedCount = 0;
      for (let start = 0; start < rows.length; start += limit)
        revokedCount += await deps.consent.revokeMany(
          principal.userId,
          rows.slice(start, start + limit).map(({ id, revision }) => ({ id, revision })),
        );
      return { ok: true, value: { provider: 'discord', revokedCount } };
    },
  };
  return {
    links,
    async list(userId: string): Promise<DiscordPersonalLink[]> {
      const rows = await deps.consent.personal(userId);
      const resolved = await resolve(userId, rows, () => deps.consent.personal(userId));
      return resolved.map(({ row, projection }) => legacy(row, projection));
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
