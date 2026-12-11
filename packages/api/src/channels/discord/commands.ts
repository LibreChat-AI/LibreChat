import { createHash, createHmac, randomUUID } from 'node:crypto';
import type {
  createDiscordConsentStorage,
  DiscordConsentDestination,
  DiscordEffectClaim,
  DiscordDirectAdmission,
} from '@librechat/data-schemas';
import type { DiscordComponents } from './component';
import type { DiscordPrivateReply } from './webhook';
import type { DiscordInteraction } from './control';
import copy from './locales/en.json';

export interface AdmittedInteraction extends DiscordInteraction {
  sender?: { userId: string; revision: string };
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
  settings: () => Promise<{
    ticketLifetimeMs: number;
    linkLifetimeMs: number;
    mode: 'oauth' | 'modal_pin';
    pinAttempts: number;
  }>;
  components: DiscordComponents;
  key: Buffer;
  previousKey?: Buffer;
  webBase: string;
  now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  return async (
    event: AdmittedInteraction,
    fence: DiscordEffectClaim | DiscordDirectAdmission,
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
    const modal = settings.mode === 'modal_pin';
    const scope = {
      applicationId: event.applicationId,
      guildId: event.guildId,
      channelId: event.channelId,
      actorId: event.actorId,
    };
    if (command === 'confirm') {
      if ('fingerprint' in fence) return { content: copy.expired };
      // Only the member the modal was opened for, in modal mode, on a ticket a browser accepted.
      const signed = deps.components.verify(event.reference, scope, now())?.kind === 'pinm';
      // A retry of the interaction that already activated the link reports that outcome, even
      // after its code button expired: confirmedBy names that exact interaction.
      if (modal && allowed && current?.state === 'active')
        return { content: current.confirmedBy === event.eventId ? copy.linked : copy.expired };
      if (
        !modal ||
        !signed ||
        !allowed ||
        current?.state !== 'accepted' ||
        !current.userId ||
        !current.acceptedFrom
      )
        return { content: copy.expired };
      const counted = await deps.consent.attempt(destination, {
        revision: current.revision,
        eventId: event.eventId,
        max: settings.pinAttempts,
      });
      if (counted === 'exhausted') return { content: copy.pinExhausted };
      if (!counted) return { content: copy.expired };
      const expected = deps.components.pins(
        current.ticketHash,
        current.acceptedFrom,
        current.userId,
      );
      if (!deps.components.matches(expected, event.pin ?? '')) {
        if (counted !== 'last') return { content: copy.pinWrong };
        // The last allowed attempt was wrong: the ticket ends now instead of inviting a retry.
        await deps.consent.exhaust(destination, current.revision);
        return { content: copy.pinExhausted };
      }
      const linked = await deps.consent.confirm(destination, fence, {
        revision: current.revision,
        expiresAt: new Date(now() + settings.linkLifetimeMs),
      });
      return { content: linked ? copy.linked : copy.expired };
    }
    if (allowed && current?.state === 'active') return { content: copy.linked };
    const code = (expiresAtMs: number) => ({
      type: 2 as const,
      style: 1 as const,
      label: copy.codeStep,
      custom_id: deps.components.sign('pin', scope, expiresAtMs),
    });
    // The browser already approved: the code it showed is still valid for this ticket.
    if (modal && allowed && current?.state === 'accepted')
      return {
        content: copy.enterCode,
        components: [{ type: 1, components: [code(current.expiresAt.getTime())] }],
      };
    const url = discordWebOrigin(deps.webBase);
    if (!url) return { content: copy.unconfigured };
    const target = new URL('channels/link', url.href.endsWith('/') ? url : url.href + '/');
    // Discord link buttons accept at most 2048 characters, including the 43-character ticket.
    if (target.href.length + '#discord.'.length + 43 > 2048) return { content: copy.unconfigured };
    const keys = deps.previousKey ? [deps.key, deps.previousKey] : [deps.key];
    const tokens = keys.map((key) =>
      discordConsentReference(key, 'browser', event.applicationId + '/' + event.eventId),
    );
    // A newer /link replaces a ticket the browser accepted but never proved.
    const ticket = await deps.consent.issue(destination, fence, {
      linkId: randomUUID(),
      ticketHash: digest(tokens[0]),
      expiresAt: new Date(now() + settings.ticketLifetimeMs),
      actorHandle: event.actorHandle,
      replace: !modal,
    });
    if (!ticket || ticket.state !== 'pending') return { content: copy.expired };
    const token = tokens.find((candidate) => digest(candidate) === ticket.ticketHash);
    if (!token) return { content: copy.expired };
    target.hash = 'discord.' + token;
    const open = (label: string) => ({
      type: 2 as const,
      style: 5 as const,
      label,
      url: target.href,
    });
    if (modal)
      return {
        content: copy.startPin,
        components: [
          { type: 1, components: [open(copy.openStep), code(ticket.expiresAt.getTime())] },
        ],
      };
    return { content: copy.start, components: [{ type: 1, components: [open(copy.open)] }] };
  };
}
