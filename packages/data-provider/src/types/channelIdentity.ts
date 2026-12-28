/** Supplied by authenticated channel ingress, never by browser identity fields. */
export interface SlackChannelExternalIdentity {
  provider?: never;
  applicationId?: never;
  guildId?: never;
  tenantId: string;
  channelId: string;
  channelRevision: string;
  teamId: string;
  /** Slack app installation ID binding workspace-scoped links to a single Slack app. */
  appId?: string;
  externalUserId: string;
  agentId: string;
}

export interface DiscordChannelExternalIdentity {
  provider: 'discord';
  tenantId: string;
  channelId: string;
  channelRevision: string;
  agentId: string;
  applicationId: string;
  guildId: string;
  externalUserId: string;
  teamId?: never;
}

export type ProviderChannelExternalIdentity =
  | SlackChannelExternalIdentity
  | DiscordChannelExternalIdentity;

export type ChannelExternalIdentity = SlackChannelExternalIdentity;

export type ChannelIdentityScope = 'workspace';

export interface ChannelLink {
  identity: ChannelExternalIdentity;
  linkId: string;
  revision: string;
  scope?: ChannelIdentityScope;
  userId: string;
  expiresAtMs: number;
  lastUsedAtMs?: number;
  actorHandle?: string;
}

export interface ChannelLinkView {
  identity: ChannelExternalIdentity;
  linkId: string;
  revision: string;
  /** Workspace-scoped Slack links apply across all authorized agents in the workspace. */
  scope?: ChannelIdentityScope;
  /** Unavailable is a current-authority projection; the owner can still revoke stored consent. */
  state: 'pending' | 'accepted' | 'active' | 'revoked' | 'expired' | 'unavailable';
  expiresAtMs: number;
  /** Last active use timestamp for sliding expiration display. */
  lastUsedAtMs?: number;
  /** Populated only for the signed-in owner or verified external actor. */
  accountLabel?: string;
  /** On the link page only: the name the Slack account gives itself, where the app may read it. */
  actorName?: string;
  /** On the link page only: whether both accounts have the same email. Absent where unknown. */
  emailMatches?: boolean;
  /** The Slack app needs to be reinstalled before it can verify the account. */
  requiresSlackReconnect?: boolean;
  /** Sanitized human-readable Slack @handle (without leading @) when resolved. */
  actorHandle?: string;
  /** Active Slack workspace name when resolved. */
  workspaceName?: string;
  /** Originating Slack channel/DM ID for deep-linking back to Slack (never raw prompt text). */
  originExternalChannelId?: string;
  /** Whether an unexpired held first prompt is queued to auto-replay upon confirmation. */
  hasPendingPrompt?: boolean;
  /** Set true on confirmation when a held first prompt was admitted for replay. */
  replayed?: boolean;
  /** Set true when the replayed first prompt had Slack file attachments that were not read. */
  replayedAttachments?: boolean;
}

/** Browser-only projection. Discord actor, tenant and agent identifiers stay on the server. */
export interface DiscordConsentPreview {
  provider: 'discord';
  state: 'pending' | 'accepted' | 'active';
  revision: string;
  expiresAtMs: number;
  accountLabel: string;
  /** Where the link applies. Shown only to a user who may use the bound agent. */
  scopeType: 'guild' | 'channel' | 'dm';
  workspaceName?: string;
  channelName?: string;
  /** Discord username of the member who ran `/link`. */
  actorHandle?: string;
  /** How the Discord account is proven after the browser accepts. */
  authMode: 'oauth' | 'modal_pin';
  /** Present on an accepted ticket: the proof step this browser must take next. */
  nextStep?: 'oauth_redirect' | 'modal_pin';
  redirectUrl?: string;
  /** Modal mode: the one-time code to enter in Discord, shown only to the accepting user. */
  pin?: string;
}
export type ChannelConsentView = ChannelLinkView | DiscordConsentPreview;

export interface DiscordPersonalLink {
  provider: 'discord';
  linkId: string;
  revision: string;
  state: 'accepted' | 'active' | 'unavailable' | 'revoked' | 'expired';
  destination?: { guild: string; channel: string };
}

export type PersonalChannelLink = ChannelLinkView | DiscordPersonalLink;
export type ChannelLinkRevocation =
  | ChannelLinkView
  | Pick<DiscordPersonalLink, 'provider' | 'linkId' | 'state'>;

export interface ChannelLinkTicket {
  linkId: string;
  /** Digest of the random ticket, used only to bind a signed Slack reply. */
  attempt: string;
  url: string;
  expiresAtMs: number;
}

export type ChannelIdentityError =
  | 'invalid_ticket'
  | 'expired'
  | 'changed'
  | 'forbidden'
  | 'already_linked'
  | 'confirmation_required'
  | 'revoked'
  | 'reauthenticate'
  | 'unavailable';

export type ChannelIdentityResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: ChannelIdentityError } };

export interface ChannelLinkAcceptance {
  ticket: string;
  expectedRevision: string;
}

/** Browser adapter supplied by the authenticated route host. */
export interface ChannelIdentityClient {
  preview(ticket: string): Promise<ChannelIdentityResult<ChannelConsentView>>;
  accept(input: ChannelLinkAcceptance): Promise<ChannelIdentityResult<ChannelConsentView>>;
  list(): Promise<PersonalChannelLink[]>;
  revoke(linkId: string, revision: string): Promise<ChannelIdentityResult<ChannelLinkRevocation>>;
}
