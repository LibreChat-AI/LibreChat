import { createHash, createHmac, randomUUID } from 'node:crypto';
import type {
  createDiscordConsentStorage,
  DiscordConsentDestination,
  DiscordEffectClaim,
} from '@librechat/data-schemas';
import type { DiscordPrivateReply } from './webhook';
import type { DiscordInteraction } from './control';
import copy from './locales/en.json';

export interface AdmittedInteraction extends DiscordInteraction {
  askOwner?: { userId: string; revision: string };
  installationId: string;
  applicationRevision: string;
  installationRevision: string;
  bindingRevision: string | null;
  registrationGeneration: string | null;
}
export interface DiscordConsentAuthority {
  destination: DiscordConsentDestination;
  agentId: string;
}
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export function discordConsentKey(secret: string): Buffer {
  return createHmac('sha256', Buffer.from(secret, 'hex'))
    .update('librechat-discord-consent-v1')
    .digest();
}
export function discordConsentReference(
  key: Buffer,
  kind: 'browser' | 'button',
  value: string,
): string {
  return createHmac('sha256', key).update(kind).update('\0').update(value).digest('base64url');
}
/** Display the same account label in the browser and the private Discord confirmation. */
export function discordAccountLabel(name: string | null | undefined, ticketHash: string): string {
  const clean = name?.trim().normalize('NFC');
  if (
    clean &&
    !/[\p{Cc}\p{Cf}]/u.test(clean) &&
    !clean.includes('://') &&
    !/[^\s@]+@[^\s@]+\.[^\s@]+|\d{15,}|\b[a-f\d]{24}\b/i.test(clean)
  ) {
    return Array.from(clean).slice(0, 60).join('');
  }
  return copy.verification + ' ' + ticketHash.slice(0, 8).toUpperCase();
}
export function discordConsentLabel(label: string): string {
  return label
    .replace(/[\\*`_~|>[\]()]/g, '\\$&')
    .replace(/@/g, '@\u200b')
    .replace(/</g, '\\<');
}
export function discordWebOrigin(base: string): URL | null {
  try {
    const url = new URL(base);
    if (url.username || url.password || url.search || url.hash) return null;
    if (url.protocol === 'https:') return url;
    return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      ? url
      : null;
  } catch {
    return null;
  }
}
export function createDiscordCommandService(deps: {
  consent: ReturnType<typeof createDiscordConsentStorage>;
  current: (event: AdmittedInteraction) => Promise<DiscordConsentAuthority | null>;
  canUse: (userId: string, agentId: string) => Promise<boolean>;
  settings: () => Promise<{ ticketLifetimeMs: number; linkLifetimeMs: number }>;
  key: Buffer;
  webBase: string;
  now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  return async (
    event: AdmittedInteraction,
    fence: DiscordEffectClaim,
  ): Promise<DiscordPrivateReply> => {
    const { command } = event;
    if (command === 'ask') {
      return { content: event.bindingRevision ? copy.askLink : copy.unbound };
    }
    const authority = await deps.current(event);
    if (!authority) {
      const unavailable = { confirm: copy.expired, link: copy.unboundLink, status: copy.unbound };
      return { content: unavailable[command] };
    }
    const { destination, agentId } = authority;
    const current = await deps.consent.actor(destination);
    const allowed = current?.userId && (await deps.canUse(current.userId, agentId));
    if (command === 'status')
      return { content: current?.state === 'active' && allowed ? copy.linked : copy.notLinked };
    const settings = await deps.settings();
    if (command === 'confirm') {
      if (
        !event.reference ||
        !allowed ||
        !current ||
        !['active', 'accepted'].includes(current.state)
      )
        return { content: copy.expired };
      const result = await deps.consent.confirm(destination, fence, {
        referenceHash: digest(event.reference),
        revision: current.revision,
        expiresAt: new Date(now() + settings.linkLifetimeMs),
      });
      return { content: result ? copy.linked : copy.expired };
    }
    if (allowed && current?.state === 'active') return { content: copy.linked };
    if (allowed && current?.state === 'accepted' && current.label) {
      return {
        content: copy.confirmPrompt + ' ' + discordConsentLabel(current.label),
        components: [
          {
            type: 1,
            components: [
              {
                type: 2,
                style: 1,
                label: copy.confirm,
                custom_id: discordConsentReference(deps.key, 'button', current.ticketHash),
              },
            ],
          },
        ],
      };
    }
    const url = discordWebOrigin(deps.webBase);
    if (!url) return { content: copy.unconfigured };
    const token = discordConsentReference(
      deps.key,
      'browser',
      event.applicationId + '/' + event.eventId,
    );
    const ticket = await deps.consent.issue(destination, fence, {
      linkId: randomUUID(),
      ticketHash: digest(token),
      expiresAt: new Date(now() + settings.ticketLifetimeMs),
    });
    if (!ticket || ticket.state !== 'pending') return { content: copy.expired };
    const target = new URL('channels/link', url.href.endsWith('/') ? url : url.href + '/');
    target.hash = 'discord.' + token;
    return {
      content: copy.start,
      components: [
        { type: 1, components: [{ type: 2, style: 5, label: copy.open, url: target.href }] },
      ],
    };
  };
}
