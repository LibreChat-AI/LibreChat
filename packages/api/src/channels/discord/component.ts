import { timingSafeEqual } from 'node:crypto';
import type { DiscordKeyring } from './keys';
import copy from './locales/en.json';

export type DiscordComponentKind = 'pin' | 'pinm';
export interface DiscordComponentScope {
  applicationId: string;
  guildId: string;
  channelId: string;
  actorId: string;
}
/** A synchronous interaction response: a one-field modal or a private notice. */
export type DiscordSyncReply =
  | {
      type: 9;
      data: {
        custom_id: string;
        title: string;
        components: [
          {
            type: 1;
            components: [
              {
                type: 4;
                custom_id: 'pin';
                label: string;
                style: 1;
                min_length: 6;
                max_length: 6;
                required: true;
              },
            ];
          },
        ];
      };
    }
  | { type: 4; data: { content: string; flags: 64; allowed_mentions: { parse: [] } } };

const shape = /^lc1:(pin|pinm):([0-9a-z]{1,9}):([A-Za-z0-9_-]{43})$/;
// 32 symbols without the look-alikes I, O, 0 and 1: five bits per character.
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const discordPinShape: RegExp = /^[A-HJ-NP-Z2-9]{6}$/;

export interface DiscordComponents {
  sign(kind: DiscordComponentKind, scope: DiscordComponentScope, expiresAtMs: number): string;
  verify(
    id: string | undefined,
    scope: DiscordComponentScope,
    now: number,
  ): { kind: DiscordComponentKind; expiresAtMs: number } | null;
  /** The code shown to the browser user who accepted this ticket revision. */
  pin(ticketHash: string, acceptedFrom: string, userId: string): string;
  /** That code under every live key: one shown before a key rotation is still the issued code. */
  pins(ticketHash: string, acceptedFrom: string, userId: string): string[];
  matches(expected: readonly string[], submitted: string): boolean;
  /** Opens the code modal for the member the button was issued to, or says it has expired. */
  open(id: string | undefined, scope: DiscordComponentScope, now: number): DiscordSyncReply;
}

/**
 * Signed component ids and the linking PIN. An id names its kind and expiry and carries a MAC
 * over the application, guild, channel and member it was issued to, so another member cannot use
 * it and no stored state is needed to check it. The PIN is derived, never stored: only the
 * browser that accepted the ticket is shown it.
 */
export function createDiscordComponents(
  keys: Pick<DiscordKeyring, 'mac' | 'macs' | 'verify'>,
): DiscordComponents {
  const data = (kind: DiscordComponentKind, scope: DiscordComponentScope, expiry: string) =>
    [kind, scope.applicationId, scope.guildId, scope.channelId, scope.actorId, expiry].join('|');
  function sign(kind: DiscordComponentKind, scope: DiscordComponentScope, expiresAtMs: number) {
    const expiry = Math.floor(expiresAtMs / 1000).toString(36);
    const mac = keys.mac('component', data(kind, scope, expiry)).toString('base64url');
    return 'lc1:' + kind + ':' + expiry + ':' + mac;
  }
  function verify(
    id: string | undefined,
    scope: DiscordComponentScope,
    now: number,
  ): { kind: DiscordComponentKind; expiresAtMs: number } | null {
    const parts = shape.exec(id ?? '');
    if (!parts) return null;
    const kind = parts[1] === 'pin' ? 'pin' : 'pinm';
    const expiresAtMs = parseInt(parts[2], 36) * 1000;
    if (!(expiresAtMs > now)) return null;
    return keys.verify('component', data(kind, scope, parts[2]), Buffer.from(parts[3], 'base64url'))
      ? { kind, expiresAtMs }
      : null;
  }
  const material = (ticketHash: string, acceptedFrom: string, userId: string) =>
    ['code', ticketHash, acceptedFrom, userId].join('|');
  const code = (mac: Buffer) => {
    let value = '';
    for (let index = 0; index < 6; index++) value += alphabet[mac[index] & 31];
    return value;
  };
  return {
    sign,
    verify,
    pin(ticketHash: string, acceptedFrom: string, userId: string): string {
      return code(keys.mac('component', material(ticketHash, acceptedFrom, userId)));
    },
    pins(ticketHash: string, acceptedFrom: string, userId: string): string[] {
      return keys.macs('component', material(ticketHash, acceptedFrom, userId)).map(code);
    },
    matches(expected: readonly string[], submitted: string): boolean {
      const value = submitted.trim().toUpperCase();
      if (!discordPinShape.test(value)) return false;
      // Compare against every candidate so timing does not reveal which key issued the code.
      let match = false;
      for (const candidate of expected)
        if (timingSafeEqual(Buffer.from(candidate), Buffer.from(value))) match = true;
      return match;
    },
    open(id: string | undefined, scope: DiscordComponentScope, now: number): DiscordSyncReply {
      const button = verify(id, scope, now);
      if (button?.kind !== 'pin')
        return {
          type: 4,
          data: { content: copy.expired, flags: 64, allowed_mentions: { parse: [] } },
        };
      return {
        type: 9,
        data: {
          custom_id: sign('pinm', scope, button.expiresAtMs),
          title: copy.pinTitle,
          components: [
            {
              type: 1,
              components: [
                {
                  type: 4,
                  custom_id: 'pin',
                  label: copy.pinLabel,
                  style: 1,
                  min_length: 6,
                  max_length: 6,
                  required: true,
                },
              ],
            },
          ],
        },
      };
    },
  };
}
