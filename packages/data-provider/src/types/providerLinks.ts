export type ChannelLinkProvider = 'slack' | 'discord';
export type ChannelLinkState = 'active' | 'pending' | 'unavailable' | 'expired' | 'revoked';
export type ChannelLinkReason =
  | 'awaiting_confirmation'
  | 'binding_changed'
  | 'access_revoked'
  | 'server_disconnected'
  | 'provider_disabled'
  | 'unknown';

export interface ChannelProviderSummary {
  provider: ChannelLinkProvider;
  activeCount: number;
  attentionCount: number;
  totalCount: number;
  status: 'active' | 'attention' | 'inactive';
}

export interface ChannelLinksSummary {
  providers: ChannelProviderSummary[];
}

export interface ChannelProviderLink {
  linkId: string;
  revision: string;
  scopeType: 'guild' | 'channel' | 'dm' | 'agent' | 'workspace';
  workspaceName?: string;
  channelName?: string;
  /** Legacy per-channel Slack links only: the linked agent, so the client can show its name. */
  agentId?: string;
  actorHandle?: string;
  state: ChannelLinkState;
  reason?: ChannelLinkReason;
  lastUsedAtMs?: number;
  expiresAtMs: number;
}

export interface ChannelProviderLinksPage {
  provider: ChannelLinkProvider;
  items: ChannelProviderLink[];
  nextCursor: string | null;
}

export interface ChannelLinkRevoked {
  provider: ChannelLinkProvider;
  linkId: string;
  state: 'revoked';
  revision: string;
}

export interface ChannelLinksRevoked {
  provider: ChannelLinkProvider;
  revokedCount: number;
}
