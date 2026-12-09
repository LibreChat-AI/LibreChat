import { z } from 'zod';
import { createHash } from 'node:crypto';
import { channelSnowflakeSchema } from 'librechat-data-provider';
import type { DiscordCommandOwnership, DiscordRegistration } from 'librechat-data-provider';

export const manifest = {
  ask: 'Ask the connected LibreChat agent a question',
  link: 'Connect your LibreChat account to this channel',
  status: 'Check your connection to this channel',
} as const;
export type CommandName = keyof typeof manifest;
export const manifestVersion = 2;
export const commandNames: readonly CommandName[] = ['link', 'status', 'ask'];

interface Definition {
  name: string;
  type: number;
  description: string;
  options: unknown[];
  contexts?: number[] | null;
  integration_types?: number[] | null;
  nsfw: boolean;
  default_member_permissions: string | null;
  default_permission: boolean;
  name_localizations: Record<string, string> | null;
  description_localizations: Record<string, string> | null;
}
export interface RemoteCommand extends Definition {
  id: string;
  application_id: string;
}
const localizations = z
  .record(z.string(), z.string())
  .nullable()
  .optional()
  .transform((value) => (value && Object.keys(value).length > 0 ? value : null));
const definition = z.object({
  name: z.string(),
  type: z
    .number()
    .nullable()
    .optional()
    .transform((value) => value ?? 1),
  description: z
    .string()
    .nullable()
    .optional()
    .transform((value) => value ?? ''),
  options: z
    .array(z.unknown())
    .nullable()
    .optional()
    .transform((value) => value ?? []),
  contexts: z.array(z.number()).nullable().optional(),
  integration_types: z.array(z.number()).nullable().optional(),
  nsfw: z
    .boolean()
    .nullable()
    .optional()
    .transform((value) => value ?? false),
  default_member_permissions: z.string().nullable().default(null),
  default_permission: z
    .boolean()
    .nullable()
    .optional()
    .transform((value) => value ?? true),
  name_localizations: localizations,
  description_localizations: localizations,
});
const remote = definition.extend({
  id: channelSnowflakeSchema,
  application_id: channelSnowflakeSchema,
});
export const remoteCommands: z.ZodType<RemoteCommand[], unknown> = z.array(remote);

export function desired(name: CommandName): Definition {
  return definition.parse({
    name,
    description: manifest[name],
    options:
      name === 'ask'
        ? [
            { type: 3, name: 'prompt', description: 'What would you like to ask?', required: true },
            { type: 5, name: 'public', description: 'Show the answer in this channel' },
          ]
        : [],
    type: 1,
    contexts: [0],
    integration_types: [0],
  });
}
const option = z
  .object({
    type: z.number(),
    name: z.string(),
    description: z.string(),
    required: z.boolean().default(false),
    autocomplete: z.boolean().default(false),
    name_localizations: z.record(z.string(), z.string()).nullable().default(null),
    description_localizations: z.record(z.string(), z.string()).nullable().default(null),
  })
  .strict();
export function fingerprint(value: Definition): string {
  const parsed = definition.parse(value);
  parsed.options = parsed.options.map((value) => {
    const normalized = option.safeParse(value);
    return normalized.success ? normalized.data : value;
  });
  return createHash('sha256').update(JSON.stringify(parsed)).digest('hex');
}
export function verifiedCommand(
  value: unknown,
  name: CommandName,
  applicationId: string,
): DiscordCommandOwnership | null {
  const result = remote.safeParse(value);
  if (!result.success || result.data.application_id !== applicationId) return null;
  const digest = fingerprint(result.data);
  return digest === fingerprint(desired(name)) ? { id: result.data.id, definition: digest } : null;
}
export type CommandPlan =
  | { action: 'missing' | 'conflict' }
  | { action: 'update'; id: string }
  | { action: 'adopt'; command: DiscordCommandOwnership };

export function planCommand(
  name: CommandName,
  applicationId: string,
  commands: RemoteCommand[],
  state: DiscordRegistration,
  now: number,
): CommandPlan {
  const owned = state.owned[name];
  const current = commands.find((command) => command.type === 1 && command.name === name);
  if (owned && commands.some((command) => command.id === owned.id && command !== current))
    return { action: 'conflict' };
  if (!current) return { action: 'missing' };
  const exact = verifiedCommand(current, name, applicationId);
  if (current.application_id !== applicationId) return { action: 'conflict' };
  if (owned && current.id !== owned.id) {
    const intent = state.intents[name];
    if (
      !intent ||
      intent.oldId !== owned.id ||
      intent.revision !== state.revision ||
      intent.version !== manifestVersion ||
      intent.expiresAt <= now
    )
      return { action: 'conflict' };
  }
  if (exact) return { action: 'adopt', command: exact };
  if (owned && current.id === owned.id && fingerprint(current) === owned.definition)
    return { action: 'update', id: owned.id };
  return { action: 'conflict' };
}
