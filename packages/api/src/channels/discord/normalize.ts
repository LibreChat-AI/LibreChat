import { z } from 'zod';
import { channelSnowflakeSchema } from 'librechat-data-provider';
import type { ApiChannelRegistration, ApiChannels } from '../registry';
import type { DiscordAskInput } from './ask';
import { parseDiscordAskOptions } from './ask';

/** Where a member acted; the same shape for commands, buttons and modals. */
export interface DiscordScope {
  applicationId: string;
  guildId: string;
  channelId: string;
  actorId: string;
}

/** A command as the ingress runtime admits it, before the gateway's reply token is attached. */
export interface DiscordCommand extends DiscordScope {
  eventId: string;
  command: 'link' | 'status' | 'confirm' | 'ask';
  ask?: DiscordAskInput;
  attachmentLimit?: number;
  reference?: string;
  /** The code a member typed into the linking modal; compared only by the worker. */
  pin?: string;
  commandId?: string;
  /** Discord username, kept only when it has the documented handle shape. */
  actorHandle?: string;
}

export type DiscordNormalized =
  | { kind: 'command'; value: DiscordCommand }
  /** A button press, answered at once with the linking modal or a private notice. */
  | { kind: 'component'; eventId: string; id: string | undefined; scope: DiscordScope }
  | {
      kind: 'refused';
      reason: 'unsupported_interaction' | 'invalid_options';
      eventId?: string;
      command?: DiscordCommand['command'];
    };

/**
 * The Discord Channels capability the API registers. The normalizer sees only a verified payload
 * with the reply token removed; it never receives credentials or the execution host.
 */
export interface DiscordChannels extends ApiChannels {
  normalize(payload: unknown, applicationId: string): DiscordNormalized;
}

/** The API's Discord registration on the shared provider descriptor. */
export type DiscordRegistration = ApiChannelRegistration<'discord', DiscordChannels>;

/** Types the registration `DiscordControl.js` composes, so its shape is checked at build time. */
export function createDiscordRegistration(channels: DiscordChannels): DiscordRegistration {
  return { name: 'discord', channels };
}

export const discordHandle: RegExp = /^[a-z0-9_.]{2,32}$/;

const interaction = z.object({
  application_id: channelSnowflakeSchema,
  type: z.number().int(),
  id: channelSnowflakeSchema,
  attachment_size_limit: z.number().int().nonnegative().optional(),
  guild_id: channelSnowflakeSchema,
  channel_id: channelSnowflakeSchema,
  member: z.object({
    user: z.object({ id: channelSnowflakeSchema, username: z.string().max(64).optional() }),
  }),
  data: z.object({
    id: z.union([channelSnowflakeSchema, z.number().int().nonnegative()]).optional(),
    type: z.number().optional(),
    name: z.enum(['link', 'status', 'ask']).optional(),
    options: z
      .array(
        z.object({
          name: z.string(),
          type: z.number().int(),
          value: z.union([z.string(), z.boolean()]),
        }),
      )
      .max(2)
      .optional(),
    component_type: z.number().optional(),
    custom_id: z.string().max(100).optional(),
    components: z
      .array(
        z.object({
          components: z
            .array(z.object({ custom_id: z.string().max(100), value: z.string().max(64) }))
            .max(1),
        }),
      )
      .max(1)
      .optional(),
  }),
});

/** Maps a verified guild interaction to the command the ingress runtime admits. */
export function normalizeDiscordInteraction(
  payload: unknown,
  applicationId: string,
): DiscordNormalized {
  const parsed = interaction.safeParse(payload);
  if (!parsed.success || parsed.data.application_id !== applicationId)
    return { kind: 'refused', reason: 'unsupported_interaction' };
  const value = parsed.data;
  const scope: DiscordScope = {
    applicationId,
    guildId: value.guild_id,
    channelId: value.channel_id,
    actorId: value.member.user.id,
  };
  if (value.type === 3 && value.data.component_type === 2)
    return { kind: 'component', eventId: value.id, id: value.data.custom_id, scope };
  const commandId =
    value.type === 2 && typeof value.data.id === 'string' ? value.data.id : undefined;
  const field = value.data.components?.[0]?.components[0];
  let command: DiscordCommand['command'] | undefined;
  if (value.data.type === 1 && commandId) command = value.data.name;
  if (value.type === 5 && field?.custom_id === 'pin' && value.data.custom_id) command = 'confirm';
  if (!command) return { kind: 'refused', reason: 'unsupported_interaction', eventId: value.id };
  const ask = command === 'ask' ? parseDiscordAskOptions(value.data.options ?? []) : null;
  if (command === 'ask' && !ask)
    return { kind: 'refused', reason: 'invalid_options', eventId: value.id, command };
  return {
    kind: 'command',
    value: {
      ...scope,
      eventId: value.id,
      command,
      ...(ask ? { ask, attachmentLimit: value.attachment_size_limit } : {}),
      ...(commandId ? { commandId } : {}),
      ...(command === 'confirm' && { reference: value.data.custom_id, pin: field?.value }),
      ...(discordHandle.test(value.member.user.username ?? '') && {
        actorHandle: value.member.user.username,
      }),
    },
  };
}
