import { z } from 'zod';
import type {
  ChannelStorageConfig,
  ChannelPreviewConfig,
  ChannelGatewayWirePolicy,
  SharedSlackGatewayPolicy,
} from '../config';

export const SLACK_CHANNEL_BOT_SCOPES = [
  'app_mentions:read',
  'chat:write',
  'commands',
  'reactions:read',
  'reactions:write',
  'files:read',
  'files:write',
  'im:write',
  'im:history',
  'channels:history',
  'groups:history',
  'users:read',
] as const;
/** A shared workspace's routing picker lists public channels and the private ones the bot is in. */
export const SLACK_WORKSPACE_PICKER_SCOPES = ['channels:read', 'groups:read'] as const;
/** Slack's agent view needs this scope; it is requested only with native sessions. */
export const SLACK_CHANNEL_SESSION_SCOPES = ['assistant:write'] as const;
export const SLACK_CHANNEL_BOT_EVENTS = [
  'app_home_opened',
  'app_mention',
  'message.im',
  'reaction_added',
  'reaction_removed',
] as const;
/**
 * Slack sends these only for agent sessions, which only an app declared as an agent can open. It
 * refuses a manifest that asks for the older `assistant_thread_*` events beside `agent_view`.
 */
export const SLACK_CHANNEL_SESSION_EVENTS = ['agent_session_stopped'] as const;

/** The bot scopes a Slack app needs under the deployment's native-sessions setting. */
export function slackBotScopes(nativeSessions: boolean, requireEmail = false): string[] {
  return [
    ...SLACK_CHANNEL_BOT_SCOPES,
    ...(requireEmail ? ['users:read.email'] : []),
    ...(nativeSessions ? SLACK_CHANNEL_SESSION_SCOPES : []),
  ];
}

/** The bot scopes a shared workspace installation needs: a dedicated app's, plus the picker's. */
export function slackWorkspaceBotScopes(nativeSessions: boolean, requireEmail = false): string[] {
  return [...slackBotScopes(nativeSessions, requireEmail), ...SLACK_WORKSPACE_PICKER_SCOPES];
}

/** The bot events a Slack app subscribes to under the deployment's native-sessions setting. */
export function slackBotEvents(nativeSessions: boolean): string[] {
  return nativeSessions
    ? [...SLACK_CHANNEL_BOT_EVENTS, ...SLACK_CHANNEL_SESSION_EVENTS]
    : [...SLACK_CHANNEL_BOT_EVENTS];
}
export const SLACK_CHANNEL_LIFECYCLE_EVENTS = ['app_uninstalled', 'tokens_revoked'] as const;

/** Bot and lifecycle events a shared Slack app subscribes to under the native-sessions setting. */
export function slackWorkspaceBotEvents(nativeSessions: boolean): string[] {
  return [...slackBotEvents(nativeSessions), ...SLACK_CHANNEL_LIFECYCLE_EVENTS];
}

/** Organization-owned app metadata. Submitted secrets are write-only. */
export interface SlackAppRegistration {
  appId: string;
  clientId: string;
  name?: string;
  revision: string;
  /** Install manifest with this app's webhook URLs, including `/agent` and the message shortcuts. */
  manifest?: SlackWorkspaceManifest;
  /**
   * When Slack's signed address check last arrived for the saved signing secret. Absent after a new
   * secret, and for an app that Slack checked before this was recorded.
   */
  eventsVerifiedAt?: string;
}

/** Slack's limit for an app name, counted in code points. */
const SLACK_APP_NAME_LENGTH = 35;
const RESERVED_HANDLES = new Set(['channel', 'everyone', 'group', 'here', 'slack', 'slackbot']);

/**
 * The part of a typed name that Slack takes: letters, digits, spaces, dot, hyphen, underscore. Empty
 * when no letter or digit is left.
 */
export function slackAppName(value: string): string {
  const kept = value
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .replace(/\p{Default_Ignorable_Code_Point}|[^\p{L}\p{M}\p{N} ._-]/gu, '')
    .replace(/ {2,}/g, ' ')
    .trim()
    /* A mark with no letter before it has nothing to sit on. */
    .replace(/^[\p{M} ]+/u, '');
  const points = Array.from(kept);
  let end = Math.min(points.length, SLACK_APP_NAME_LENGTH);
  /* A letter and the marks on it are kept or dropped together. */
  while (end > 0 && end < points.length && /\p{M}/u.test(points[end])) end--;
  const name = points.slice(0, end).join('').trim();
  return /[\p{L}\p{N}]/u.test(name) ? name : '';
}

/** The bot's handle for a name, which Slack limits to fewer characters than the name itself. */
export function slackBotHandle(name: string): string {
  const normalized = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/^_+/, '');
  let end = normalized.length;
  while (normalized.charCodeAt(end - 1) === 95) end--;
  const handle = normalized.slice(0, Math.min(end, 80));
  return !handle || RESERVED_HANDLES.has(handle) ? 'librechat_agent' : handle;
}

/** A shared app's manifest under the name typed for it, for the link and the copy field. */
export function nameSlackManifest(
  manifest: SlackWorkspaceManifest,
  value: string,
): SlackWorkspaceManifest {
  const name = slackAppName(value) || 'LibreChat';
  return {
    ...manifest,
    display_information: { name },
    features: {
      ...manifest.features,
      bot_user: { display_name: slackBotHandle(name) },
      ...(manifest.features.agent_view ? { agent_view: { agent_description: name } } : {}),
    },
  };
}

/* What may be typed: far more than Slack keeps, and little enough to clean at no cost. */
const SLACK_APP_NAME_INPUT_LENGTH = 200;
export const slackAppNameSchema = z
  .string()
  .trim()
  .max(SLACK_APP_NAME_INPUT_LENGTH)
  .transform(slackAppName);
export const configureSlackAppSchema = z
  .object({
    appId: z
      .string()
      .regex(/^A[A-Z0-9]+$/)
      .max(256),
    clientId: z
      .string()
      .regex(/^\d+\.\d+$/)
      .max(512),
    name: slackAppNameSchema.optional(),
    clientSecret: z.string().trim().min(1).max(512).optional(),
    signingSecret: z.string().trim().min(1).max(512).optional(),
    expectedRevision: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[\w-]+$/)
      .optional(),
  })
  .strict()
  .refine((input) =>
    Boolean(input.expectedRevision || (input.clientSecret && input.signingSecret)),
  );

export type ConfigureSlackApp = z.infer<typeof configureSlackAppSchema>;

export interface SlackAppPage {
  configured: boolean;
  canManage: boolean;
  apps: SlackAppRegistration[];
  next?: string;
  setup?: {
    redirectUri: string;
    eventsBaseUrl: string;
    interactionsBaseUrl: string;
    commandsBaseUrl?: string;
    manifest?: SlackWorkspaceManifest;
  };
}

/** A tenant's Slack installation. Provider credentials are never part of browser metadata. */
export interface SlackBotManager {
  id: string;
  name?: string;
  email?: string;
  avatar?: string;
}

export interface SlackBotManagers {
  revision: string;
  managers: SlackBotManager[];
  maxManagers: number;
}

export interface SlackWorkspace {
  tenantId?: string;
  workspaceId: string;
  appId: string;
  /** Current organization nickname, only in browser metadata; not a Slack profile name. */
  appName?: string;
  teamId: string;
  teamName: string;
  /** Only present in authenticated browser metadata. */
  canManageBot?: boolean;
  botUserId: string;
  status: 'active' | 'disconnected';
  revision: string;
  scopes: string[];
  /**
   * Only present in browser metadata of an active workspace: scopes the current settings need that
   * this installation was not granted. Reconnecting the workspace asks Slack for them.
   */
  missingScopes?: string[];
  /** Only present in browser metadata: when the gateway last delivered an event from this team. */
  lastEventAt?: string;
  /** Only present in browser metadata: when Slack last accepted a whole answer from the bot. */
  lastAnswerAt?: string;
  /**
   * Only present in the list, for an active workspace the caller manages: it has no route at all,
   * so no agent answers in it.
   */
  unrouted?: boolean;
}

export interface SlackWorkspaceStatus {
  configured: boolean;
  canManage: boolean;
  workspaces: SlackWorkspace[];
  next?: string;
}

export interface SlackWorkspaceDetail {
  configured: boolean;
  canManage: boolean;
  /** Whether this person may change who manages the bot; an older server does not say. */
  canShare?: boolean;
  workspace: SlackWorkspace;
  /** Whether a gateway checked in recently; only present for a configured deployment. */
  gatewaySeen?: boolean;
  /** Present when the gateway that checks in is older than this server. */
  gatewayOutdated?: boolean;
}

/** A Slack channel the workspace bot can see, for the routing table's picker. */
export interface SlackChannelOption {
  id: string;
  name: string;
  private: boolean;
  /** A route already sends this channel to an agent. */
  routed: boolean;
}
export interface SlackChannelOptions {
  channels: SlackChannelOption[];
  /** Slack listed more channels than one request reads; a pasted channel link finds the rest. */
  truncated?: boolean;
}

/** One row of a workspace's routing table; no externalChannelId is the workspace's default route. */
export interface SlackWorkspaceRouteRow {
  externalChannelId?: string;
  /** Absent when the bot cannot read the channel, for example before a reconnect grants the scope. */
  channelName?: string;
  /** Known with the name: a private channel the bot is in. */
  private?: boolean;
  /** The agent connection that receives the channel. */
  channelId: string;
  agentId: string;
  /** Only present when the requesting user has VIEW access to the agent. */
  agentName?: string;
  /** The agent no longer exists, so nothing answers here until another is chosen. */
  agentDeleted?: true;
  revision: string;
}
/** An agent connected to the workspace that the requesting user can view. */
export interface SlackWorkspaceAgentOption {
  channelId: string;
  agentId: string;
  name: string;
}
export interface SlackWorkspaceRoutes {
  routes: SlackWorkspaceRouteRow[];
  agents: SlackWorkspaceAgentOption[];
  next?: string;
}
export interface AssignSlackWorkspaceRoute {
  externalChannelId?: string;
  channelId: string;
  expectedRevision?: string;
}
export interface RemoveSlackWorkspaceRoute {
  externalChannelId?: string;
  expectedRevision: string;
}

export interface SlackWorkspaceRouteTarget {
  externalChannelId?: string;
  revision: string;
}
export interface SlackWorkspaceRoutePage {
  routes: SlackWorkspaceRouteTarget[];
  next?: string;
}
export interface SlackWorkspaceRouteStatus {
  /** Only present when the requesting user has VIEW access to the assigned agent. */
  assignedAgentName?: string;
  canReplace: boolean;
  occupied: boolean;
  assignedToThisChannel: boolean;
  revision?: string;
}
export interface SetSlackWorkspaceRoute {
  channelRevision: string;
  externalChannelId?: string;
  expectedRevision?: string;
}

export interface SlackWorkspaceConnect {
  url: string;
  flowId: string;
  expiresInSeconds: number;
}

/** Deployment-service protocol; never returned by browser configuration endpoints. */
export interface SharedSlackGatewayBootstrap {
  gateway: ChannelGatewayWirePolicy;
  workers: SharedSlackGatewayPolicy;
  messageAdapter: boolean;
}

export interface SharedSlackAppSecurity {
  tenantId: string;
  appId: string;
  signingSecret: string;
}

/** One signed Slack request, sent so that the server can name the saved app that signed it. */
export interface SharedSlackSignedRequest {
  tenantId: string;
  appId?: string;
  /** The team a request that names no app came from: only the apps installed there are tried. */
  teamId?: string;
  timestamp: string;
  signature: string;
  /** The received bytes in base64. */
  body: string;
  /** Slack's address check at the events address, which is about to be answered. */
  addressCheck: boolean;
}

/**
 * `appId` is absent when two saved apps hold the same secret, so neither can be told apart. `held`
 * answers a gateway that asked: an app is being created, so answer its address check unchecked.
 */
export type SharedSlackSigner =
  | { signed: false; held?: boolean }
  | { signed: true; appId?: string };

export type SharedSlackRoute =
  | { kind: 'bound'; tenantId: string; workspaceId: string; channelId: string }
  | { kind: 'unmapped' | 'retired_thread'; workspace: SlackWorkspace; botToken: string };

const routingId = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[\w-]+$/);
const messageKey = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^:\s/\\]+:\d{1,10}\.\d{1,6}$/);
export const sharedSlackRouteLookupSchema = z
  .object({
    appId: routingId,
    teamId: routingId,
    target: z.discriminatedUnion('kind', [
      z
        .object({
          kind: z.literal('thread'),
          actorId: routingId,
          externalChannelId: routingId,
          externalThreadKey: messageKey,
        })
        .strict(),
      z.object({ kind: z.literal('run'), runId: routingId }).strict(),
      z.object({ kind: z.literal('link'), linkId: routingId }).strict(),
      z.object({ kind: z.literal('message'), externalMessageKey: messageKey }).strict(),
    ]),
  })
  .strict()
  .refine(
    ({ target }) =>
      target.kind !== 'thread' ||
      target.externalThreadKey.startsWith(`${target.externalChannelId}:`),
  );
export type SharedSlackRouteLookup = z.infer<typeof sharedSlackRouteLookupSchema>;

/** Whose messages of a Slack thread a run may read besides the one that started it. */
export const CHANNEL_THREAD_CONTEXTS = ['off', 'own', 'everyone'] as const;
export type ChannelThreadContext = (typeof CHANNEL_THREAD_CONTEXTS)[number];

interface AgentChannelBase {
  channelId: string;
  tenantId?: string;
  agentId: string;
  createdBy: string;
  status: 'pending_install' | 'active' | 'disabled' | 'deleting';
  credentialMode: 'shared' | 'per_user';
  /** Absent means `everyone`. */
  threadContext?: ChannelThreadContext;
  /** Changes whenever existing identity/execution consent must be re-established. */
  revision: string;
  /** When a gateway bound to this connection last finished starting, in epoch milliseconds. */
  gatewayStartedAt?: number;
  /** When the newest message for this connection arrived, in epoch milliseconds. Read, not stored. */
  lastMessageAt?: number;
}

export interface SlackAgentChannel extends AgentChannelBase {
  type: 'slack';
  discord?: never;
  installationId?: never;
  /** Shared app installation; credentials remain owned by the workspace. */
  workspaceId?: string;
  slack?: {
    teamId: string;
    appId: string;
    botUserId: string;
    /** For a channel with its own token: whether Slack names this app for it. Absent until it answers. */
    appIdVerified?: boolean;
  };
}

/** Whether Slack vouches for the channel's app: an installed shared app, or its own bot token. */
export function isSlackAppVerified(
  channel: Pick<SlackAgentChannel, 'workspaceId' | 'slack'>,
): boolean {
  return Boolean(channel.slack && (channel.workspaceId || channel.slack.appIdVerified === true));
}

/** Whether Slack has yet to name the app of a channel with its own bot token. */
export function isSlackAppUnanswered(
  channel: Pick<SlackAgentChannel, 'workspaceId' | 'slack'>,
): boolean {
  return Boolean(channel.slack && !channel.workspaceId && channel.slack.appIdVerified == null);
}

export interface DiscordDestination {
  applicationId: string;
  guildId: string;
  installationId: string;
  externalChannelId: string;
}

export interface DiscordBindingGrant {
  agentId: string;
  createdBy: string;
  installationRevision: string;
  token: string;
  channelName?: string;
}

/** Guild-installed Discord contract; not yet accepted by channel creation or storage. */
export interface DiscordAgentChannel extends AgentChannelBase {
  type: 'discord';
  credentialMode: 'per_user';
  installationId?: string;
  discord?: { applicationId: string; guildId: string; botUserId: string };
  workspaceId?: never;
  slack?: never;
}

export type ProviderAgentChannel = SlackAgentChannel | DiscordAgentChannel;

/** Existing runtime and wire contracts remain Slack-only until provider dispatch is installed. */
export type AgentChannel = SlackAgentChannel;

export interface ActivateAgentChannel {
  slack: {
    appId: string;
    botToken: string;
    signingSecret?: string;
  };
}

export interface SlackChannelManifest {
  display_information: { name: string };
  features: {
    bot_user: { display_name: string };
    /** Only with native sessions: it makes Slack present the bot as an agent. */
    agent_view?: { agent_description: string };
    app_home: {
      home_tab_enabled?: boolean;
      messages_tab_enabled: true;
      messages_tab_read_only_enabled: false;
    };
    slash_commands?: Array<{
      command: string;
      description: string;
      usage_hint?: string;
      url?: string;
    }>;
    shortcuts?: Array<{
      name: string;
      type: 'message';
      callback_id: string;
      description: string;
    }>;
  };
  oauth_config: { scopes: { bot: string[] } };
  settings: {
    socket_mode_enabled: boolean;
    event_subscriptions: { bot_events: string[]; request_url?: string };
    interactivity: { is_enabled: boolean; request_url?: string };
    org_deploy_enabled: boolean;
    token_rotation_enabled: boolean;
  };
}

export interface SlackWorkspaceManifest {
  display_information: { name: string };
  features: {
    bot_user: { display_name: string };
    /** Only with native sessions: it makes Slack present the bot as an agent. */
    agent_view?: { agent_description: string };
    app_home: {
      home_tab_enabled?: boolean;
      messages_tab_enabled: true;
      messages_tab_read_only_enabled: false;
    };
    slash_commands?: Array<{
      command: string;
      description: string;
      usage_hint?: string;
      url?: string;
    }>;
    shortcuts?: SlackChannelManifest['features']['shortcuts'];
  };
  oauth_config: {
    redirect_urls: string[];
    scopes: { bot: string[] };
  };
  settings: {
    socket_mode_enabled: false;
    event_subscriptions?: { bot_events: string[]; request_url: string };
    interactivity?: { is_enabled: true; request_url: string };
    org_deploy_enabled: false;
    token_rotation_enabled: false;
  };
}

/** Private service projection; transport policy is authoritative, not independently inferred by replicas. */
export interface SlackChannelServiceBundle {
  channel: SlackAgentChannel & {
    revision: string;
    slack: { teamId: string; appId: string; botUserId: string };
  };
  credentials: { botToken: string; signingSecret?: string };
  agent: { id: string; name?: string };
  gateway: ChannelGatewayWirePolicy;
  /** `preview` is absent from servers that cannot show an answer while it is written. */
  delivery: Pick<ChannelStorageConfig, 'maxDeliveryParts'> & {
    preview?: ChannelPreviewConfig;
    telemetryFooter?: boolean;
  };
}

export type ChannelServiceBundle = SlackChannelServiceBundle;

/** One clickable starter chip sent to Slack's `assistant.threads.setSuggestedPrompts`. */
export interface SlackSuggestedPrompt {
  title: string;
  message: string;
}

/** Gateway-normalized assistant thread lifecycle event sent to the channel service. */
export interface SlackAssistantThreadEvent {
  kind: 'started' | 'context_changed';
  actor: { teamId: string; appId: string; externalUserId: string };
  externalChannelId: string;
  externalThreadKey: string;
  eventAtUs?: number;
  context?: { channelId?: string; teamId?: string };
}

/** Authorized response for an assistant thread event; starters are returned only when ACL permits. */
export interface SlackAssistantThreadResult {
  authorized: boolean;
  agentName?: string;
  suggestedPrompts?: SlackSuggestedPrompt[];
}

/** One authorized agent channel exposed to a linked Slack user in App Home or `/agent`. */
export interface SlackHomeAgent {
  channelId: string;
  agentId: string;
  name: string;
  description?: string;
  linked: boolean;
  selected: boolean;
  isDefault?: boolean;
}

/** One recent Slack thread belonging strictly to the linked user on this workspace/channel. */
export interface SlackHomeThread {
  runId: string;
  channelId: string;
  agentName: string;
  externalChannelId: string;
  externalThreadKey: string;
  state: string;
  updatedAt: number;
  url?: string;
}

/** Gateway projection for Slack App Home (`views.publish`) and Messages tab starter refresh. */
export interface SlackHomeSnapshot {
  missingAgent?: boolean;
  linked: boolean;
  accountLabel?: string;
  /** Returned only by workspace-scoped home lookups so the gateway can call `views.publish`. */
  botToken?: string;
  nativeSessions: boolean;
  activeChannelId?: string;
  agents: SlackHomeAgent[];
  recentThreads: SlackHomeThread[];
  suggestedPrompts?: SlackSuggestedPrompt[];
}

/** Result of listing, selecting, or resetting the user's preferred Slack DM/Assistant agent. */
export type SlackAgentSwitchResult =
  | {
      ok: true;
      selected: SlackHomeAgent | null;
      cleared?: boolean;
      agents: SlackHomeAgent[];
    }
  | {
      ok: false;
      missingAgent?: boolean;
      error: 'unlinked' | 'not_found' | 'ambiguous' | 'unauthorized' | 'single_agent';
      agents?: SlackHomeAgent[];
    };
