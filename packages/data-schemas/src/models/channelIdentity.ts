import { Schema } from 'mongoose';
import type {
  ProviderChannelExternalIdentity,
  ChannelExternalIdentity,
  ChannelIdentityScope,
} from 'librechat-data-provider';
import type { Model } from 'mongoose';
import { applyTenantIsolation } from './plugins/tenantIsolation';

export const SLACK_WORKSPACE_IDENTITY_INDEX = 'slack_workspace_identity_v1';

export interface ChannelIdentityPendingPrompt {
  /** Exact ticketHash this prompt belongs to; prevents cross-attempt or cross-identity replay. */
  attempt: string;
  channelId: string;
  channelRevision: string;
  agentId: string;
  eventId: string;
  externalChannelId: string;
  externalThreadKey: string;
  externalMessageKey: string;
  actor: {
    teamId: string;
    appId: string;
    externalUserId: string;
  };
  input: string;
  attachments?: true;
  expiresAtMs: number;
  replayedAtMs?: number;
  replayedRunId?: string;
}

export interface ChannelIdentityRecord {
  tenantId: string;
  identity: ChannelExternalIdentity;
  linkId: string;
  revision: string;
  /** When a link step last wrote the record with its `revision`; incidental writes leave it. */
  revisedAt?: Date;
  /** Workspace-scoped Slack identities apply across all authorized channels in `(tenantId, appId, teamId)`. */
  scope?: ChannelIdentityScope;
  /** Originating AgentChannel ID for workspace-scoped link callbacks and routing. */
  originChannelId?: string;
  /** Slack vouched for the app of the originating channel. Decides once that channel is deleted. */
  originAppVerified?: boolean;
  /** Originating Slack channel/DM ID for deep-linking back to Slack. */
  originExternalChannelId?: string;
  state: 'pending' | 'accepted' | 'active' | 'revoked';
  ticketHash: string;
  ticketExpiresAtMs: number;
  expiresAtMs: number;
  lastUsedAtMs?: number;
  userId?: string;
  accountLabel?: string;
  /** Sanitized human-readable Slack @handle (without leading @). */
  actorHandle?: string;
  slackReply?: {
    encryptedUrl: string;
    expiresAtMs: number;
    attempt: string;
    claimed?: boolean;
  };
  /** Server-side held first prompt queued to auto-replay once on link activation. */
  pendingPrompt?: ChannelIdentityPendingPrompt;
  /** Projection-safe metadata indicating whether an unexpired held prompt is queued (no prompt text). */
  pendingPromptMeta?: {
    attempt: string;
    expiresAtMs: number;
  };
  /** Minimal replay outcome retained after clearing pendingPrompt so confirmation retries stay accurate. */
  replayOutcome?: {
    attempt: string;
    attachments?: true;
  };
  /** Stored, and not yet compared with the deletion of its channel or account. */
  unchecked?: boolean;
}

export function createChannelIdentityModel(
  mongoose: typeof import('mongoose'),
): Model<ChannelIdentityRecord> {
  const identity = new Schema<ProviderChannelExternalIdentity>(
    {
      tenantId: { type: String, required: true },
      channelId: { type: String, required: true },
      channelRevision: { type: String, required: true },
      provider: { type: String, enum: ['discord'] },
      applicationId: String,
      guildId: String,
      teamId: { type: String, required: true },
      appId: String,
      externalUserId: { type: String, required: true },
      agentId: { type: String, required: true },
    },
    { _id: false },
  );
  const pendingPrompt = new Schema<ChannelIdentityPendingPrompt>(
    {
      attempt: { type: String, required: true },
      channelId: { type: String, required: true },
      channelRevision: { type: String, required: true },
      agentId: { type: String, required: true },
      eventId: { type: String, required: true },
      externalChannelId: { type: String, required: true },
      externalThreadKey: { type: String, required: true },
      externalMessageKey: { type: String, required: true },
      actor: {
        type: new Schema(
          {
            teamId: { type: String, required: true },
            appId: { type: String, required: true },
            externalUserId: { type: String, required: true },
          },
          { _id: false },
        ),
        required: true,
      },
      input: { type: String, required: true },
      attachments: Boolean,
      expiresAtMs: { type: Number, required: true },
      replayedAtMs: Number,
      replayedRunId: String,
    },
    { _id: false },
  );
  const schema = new Schema<ChannelIdentityRecord>(
    {
      tenantId: { type: String, required: true },
      identity: { type: identity, required: true },
      linkId: { type: String, required: true },
      revision: { type: String, required: true },
      revisedAt: Date,
      scope: { type: String, enum: ['workspace'] },
      originChannelId: String,
      originAppVerified: Boolean,
      originExternalChannelId: String,
      state: { type: String, enum: ['pending', 'accepted', 'active', 'revoked'], required: true },
      ticketHash: { type: String, required: true, select: false },
      ticketExpiresAtMs: { type: Number, required: true },
      expiresAtMs: { type: Number, required: true },
      lastUsedAtMs: Number,
      userId: String,
      accountLabel: String,
      actorHandle: String,
      slackReply: {
        type: new Schema(
          {
            encryptedUrl: { type: String, required: true },
            expiresAtMs: { type: Number, required: true },
            attempt: { type: String, required: true },
            claimed: Boolean,
          },
          { _id: false },
        ),
        select: false,
      },
      pendingPrompt: {
        type: pendingPrompt,
        select: false,
      },
      pendingPromptMeta: new Schema(
        {
          attempt: { type: String, required: true },
          expiresAtMs: { type: Number, required: true },
        },
        { _id: false },
      ),
      replayOutcome: new Schema(
        {
          attempt: { type: String, required: true },
          attachments: Boolean,
        },
        { _id: false },
      ),
      unchecked: Boolean,
    },
    { timestamps: true },
  );
  schema.index(
    { tenantId: 1, 'identity.channelId': 1, 'identity.teamId': 1, 'identity.externalUserId': 1 },
    { unique: true },
  );
  schema.index(
    { tenantId: 1, 'identity.teamId': 1, 'identity.appId': 1, 'identity.externalUserId': 1 },
    {
      unique: true,
      name: SLACK_WORKSPACE_IDENTITY_INDEX,
      partialFilterExpression: { scope: 'workspace' },
    },
  );
  schema.index({ tenantId: 1, 'identity.teamId': 1, 'identity.externalUserId': 1, state: 1 });
  schema.index({ tenantId: 1, linkId: 1 }, { unique: true });
  schema.index({ tenantId: 1, ticketHash: 1 }, { unique: true });
  schema.index({ tenantId: 1, userId: 1, _id: 1 });
  schema.index({ unchecked: 1 }, { sparse: true });
  applyTenantIsolation(schema);
  return (
    mongoose.models.ChannelIdentity ??
    mongoose.model<ChannelIdentityRecord>('ChannelIdentity', schema)
  );
}
