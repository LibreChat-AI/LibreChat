import { z } from 'zod';
import { channelSnowflakeSchema } from '../channelProvider';

export const configureDiscordApplicationSchema = z
  .object({
    applicationId: channelSnowflakeSchema,
    name: z.string().trim().max(100).optional(),
    botToken: z.string().trim().min(1).max(512).optional(),
    clientSecret: z.string().trim().min(1).max(512).optional(),
    expectedRevision: z.uuid().optional(),
  })
  .strict()
  .refine((input) => Boolean(input.expectedRevision || (input.botToken && input.clientSecret)));

export type ConfigureDiscordApplication = z.infer<typeof configureDiscordApplicationSchema>;

/** A Discord image hash: public, served from cdn.discordapp.com; `a_` marks an animated one. */
export const discordIconHashSchema = z.string().regex(/^(a_)?[a-f0-9]{32}$/);

export interface DiscordApplicationSummary {
  healthStatus?: 'token_invalid';
  applicationId: string;
  revision: string;
  botUserId: string;
  publicKey: string;
  name?: string;
  /** The application's icon hash, when it has one. */
  icon?: string;
  /** The bot user's avatar hash, shown when the application has no icon. */
  avatar?: string;
}
export interface DiscordGuildSummary {
  installationId: string;
  applicationId: string;
  guildId: string;
  revision: string;
  name: string;
  /** Discord's public icon hash, when the server has one. */
  icon?: string;
  state: 'active' | 'disconnected';
}
export interface DiscordApplicationsPage {
  applications: DiscordApplicationSummary[];
  next?: string;
  setup: { oauthCallbackUrl: string };
}
export interface DiscordGuildsPage {
  guilds: DiscordGuildSummary[];
  next?: string;
}

export interface DiscordBindingTarget {
  installationId: string;
  externalChannelId: string;
}
export interface DiscordAgentBinding extends DiscordBindingTarget {
  applicationId: string;
  guildId: string;
  serverName: string;
  revision: string;
  channelName?: string;
}
export interface DiscordAgentBindingsPage {
  bindings: DiscordAgentBinding[];
  next?: string;
}
export interface DiscordBindingChange extends DiscordBindingTarget {
  applicationRevision: string;
  installationRevision: string;
  expectedRevision?: string;
}
export interface DiscordBindingStatus {
  inspection?: {
    applicationRevision: string;
    installationRevision: string;
    canAssign: boolean;
  };
  revision?: string;
  occupied: boolean;
  assignedToThisAgent: boolean;
}

export type DiscordCommandName = 'link' | 'status' | 'ask';
export interface DiscordCommandOwnership {
  id: string;
  definition: string;
}
export interface DiscordRecreationIntent {
  oldId: string;
  revision: string;
  version: number;
  expiresAt: number;
}
export interface DiscordRegistrationStatus {
  state: 'registered' | 'missing' | 'conflict' | 'pending';
  command?: DiscordCommandName;
  action?: 'delete_replacement_and_register' | 'remove_or_rename_or_use_dedicated_application';
}
export interface DiscordRegistration {
  generation?: string;
  token: string;
  revision: string;
  version: number;
  status: DiscordRegistrationStatus;
  owned: Partial<Record<DiscordCommandName, DiscordCommandOwnership>>;
  intents: Partial<Record<DiscordCommandName, DiscordRecreationIntent>>;
}
