import { createHash } from 'node:crypto';
import { getTenantId } from '@librechat/data-schemas';
import type { ChannelIdentityResult, DiscordConsentPreview } from 'librechat-data-provider';
import type { createDiscordConsentStorage } from '@librechat/data-schemas';
import type { createDiscordCommandAuthority } from './commandAuthority';
import type { createDiscordManagementSettingsReader } from './runtime';
import { discordAccountLabel, discordConsentKey, discordConsentReference } from './commands';

type Consent = ReturnType<typeof createDiscordConsentStorage>;
type Ticket = NonNullable<Awaited<ReturnType<Consent['ticket']>>>;
type Actor = { userId: string; name?: string | null };
type Result = ChannelIdentityResult<DiscordConsentPreview>;

export function createDiscordBrowserConsent(
  deps: Parameters<typeof createDiscordCommandAuthority>[0] & {
    consent: Consent;
    readSettings: ReturnType<typeof createDiscordManagementSettingsReader>;
    canUse: (userId: string, agentId: string) => Promise<boolean>;
    credentialKey: () => string | undefined;
  },
): (actor: Actor, token: string, revision?: string) => Promise<Result> {
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  return async (actor, token, revision) => {
    const invalid = { ok: false, error: { code: 'invalid_ticket' } } as const;
    if (!/^[A-Za-z0-9_-]{43}$/.test(token) || !(await deps.readSettings()).enabled) return invalid;
    const hash = digest(token);
    const permitted = async (row: Ticket) => {
      if (row.userId && row.userId !== actor.userId) return false;
      const app = await deps.security(row.applicationId);
      if (!app || app.tenantId !== (getTenantId() || undefined)) return false;
      const current = await deps.admission(app, row);
      if (
        !current ||
        current.installationId !== row.installationId ||
        current.bindingRevision !== row.bindingRevision ||
        current.registrationGeneration !== row.registrationGeneration
      )
        return false;
      const grant = await deps.bindings.read(
        {
          applicationId: row.applicationId,
          guildId: row.guildId,
          installationId: row.installationId,
          externalChannelId: row.channelId,
        },
        row.bindingRevision,
      );
      return Boolean(grant && (await deps.canUse(actor.userId, grant.agentId)));
    };
    const label = discordAccountLabel(actor.name, hash);
    let row: Ticket | null;
    if (revision) {
      const secret = deps.credentialKey();
      if (!secret || !/^[a-f0-9]{64}$/i.test(secret))
        throw new Error('Discord consent credentials unavailable');
      const reference = discordConsentReference(discordConsentKey(secret), 'button', hash);
      row = await deps.consent.accept(
        {
          ticketHash: hash,
          revision,
          userId: actor.userId,
          label,
          confirmationHash: digest(reference),
        },
        permitted,
      );
    } else {
      row = await deps.consent.ticket(hash, permitted);
    }
    if (!row) return invalid;
    return {
      ok: true,
      value: {
        provider: 'discord',
        state: row.state === 'accepted' ? 'accepted' : 'pending',
        revision: row.revision,
        expiresAtMs: row.expiresAt.getTime(),
        accountLabel: row.label ?? label,
      },
    };
  };
}
