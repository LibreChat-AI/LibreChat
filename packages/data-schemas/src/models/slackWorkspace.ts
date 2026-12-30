import { Schema } from 'mongoose';
import type { SlackWorkspace } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import { applyTenantIsolation } from './plugins/tenantIsolation';

/** An organization installation; the person who installed it is not its execution owner. */
export interface SlackWorkspaceRecord extends Omit<SlackWorkspace, 'lastEventAt' | 'lastAnswerAt'> {
  encryptedBotToken?: string;
  /** When the gateway last resolved an event from this team; written at most once per interval. */
  lastEventAt?: Date;
  /** When Slack last accepted a whole answer; written at most once per interval. */
  lastAnswerAt?: Date;
  installOrder: number;
  removedAt?: Date;
  /** Who set the workspace up; unknown for those from before it was stored. */
  createdBy?: string;
  /** What an unfinished save holds out of effect; read it with `isSlackShareHeld`. */
  revoking?: string[];
  /** Raised to change the document, so that an older server's transaction on it conflicts. */
  authorityWrites?: number;
  /**
   * Who manages the bot, valid for one revision of the workspace. Without a valid list the
   * permission entries decide, which older servers write. Newer ones keep them as a copy.
   */
  managers?: { revision: string; userIds: string[] };
  /** The permission entries may not match the list yet. */
  unchecked?: boolean;
}

export interface SlackInstallRecord {
  tenantId?: string;
  stateHash: string;
  userId: string;
  appId: string;
  clientId: string;
  generation: string;
  installOrder: number;
  expiresAt: Date;
  workspaceId?: string;
  workspaceRevision?: string;
  callbackId?: string;
}

export type SlackClaimedInstall = SlackInstallRecord & { callbackId: string };

export const SLACK_APP_OWNER_PARTITION = '#owner';

export interface SlackInstallGeneration {
  tenantId?: string;
  partition: string;
  appId: string;
  revision: string;
  writes: number;
  clientId?: string;
  name?: string;
  encryptedClientSecret?: string;
  encryptedSigningSecret?: string;
  /** When the signing secret was last saved. */
  secretSavedAt?: Date;
  /** When Slack's signed address check last matched `encryptedSigningSecret`. */
  eventsVerifiedAt?: Date;
  /** Tenant owning active workspaces for this app on the global `#owner` sentinel row. */
  ownerTenant?: string;
  /** True while the first workspace activation or transfer for this app is still settling. */
  unchecked?: boolean;
  /** Lease deadline for an unchecked `#owner` claim so cleanup never deletes an in-flight install. */
  claimExpiresAt?: Date;
}

/** An address check no saved secret had signed when it arrived. */
export interface SlackHeldCheck {
  /** Its arrival: it was fresh then, however much later its secret is saved. */
  at: Date;
  timestamp: string;
  signature: string;
  /** The signed bytes in base64. */
  body: string;
}

/** An organization that is creating a Slack app: until `expiresAt` its address checks are answered. */
export interface SlackSetupRecord {
  tenantId?: string;
  partition: string;
  expiresAt: Date;
  checks?: SlackHeldCheck[];
}

export function createSlackWorkspaceModel(
  mongoose: typeof import('mongoose'),
): Model<SlackWorkspaceRecord> {
  const schema = new Schema<SlackWorkspaceRecord>(
    {
      tenantId: String,
      workspaceId: { type: String, required: true },
      appId: { type: String, required: true },
      teamId: { type: String, required: true },
      teamName: { type: String, required: true },
      botUserId: { type: String, required: true },
      status: { type: String, enum: ['active', 'disconnected'], required: true },
      revision: { type: String, required: true },
      scopes: { type: [String], required: true },
      encryptedBotToken: { type: String, select: false },
      installOrder: { type: Number, required: true },
      authorityWrites: { type: Number, default: 0 },
      removedAt: Date,
      createdBy: String,
      revoking: { type: [String], default: undefined },
      managers: {
        type: new Schema(
          {
            revision: { type: String, required: true },
            userIds: { type: [String], required: true },
          },
          { _id: false },
        ),
      },
      unchecked: Boolean,
      lastEventAt: Date,
      lastAnswerAt: Date,
    },
    { timestamps: true },
  );
  schema.index({ workspaceId: 1 }, { unique: true });
  // Slack sends one event stream per app/workspace. Its tenant owner must be unambiguous.
  schema.index({ appId: 1, teamId: 1 }, { unique: true });
  schema.index({ appId: 1, status: 1 }, { name: 'slack_app_status' });
  schema.index({ tenantId: 1, workspaceId: 1 });
  // Team names for a page of Slack links are read by tenant and team.
  schema.index({ tenantId: 1, teamId: 1 });
  schema.index({ unchecked: 1 }, { sparse: true });
  applyTenantIsolation(schema);
  return (
    mongoose.models.SlackWorkspace ?? mongoose.model<SlackWorkspaceRecord>('SlackWorkspace', schema)
  );
}

export function createSlackInstallModel(
  mongoose: typeof import('mongoose'),
): Model<SlackInstallRecord> {
  const schema = new Schema<SlackInstallRecord>(
    {
      tenantId: String,
      stateHash: { type: String, required: true, select: false },
      userId: { type: String, required: true },
      appId: { type: String, required: true },
      clientId: { type: String, required: true },
      generation: { type: String, required: true },
      installOrder: { type: Number, required: true },
      expiresAt: { type: Date, required: true },
      workspaceId: String,
      workspaceRevision: String,
      callbackId: { type: String, select: false },
    },
    { timestamps: true },
  );
  schema.index({ stateHash: 1 }, { unique: true });
  schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  schema.index({ tenantId: 1, userId: 1 });
  applyTenantIsolation(schema);
  return mongoose.models.SlackInstall ?? mongoose.model<SlackInstallRecord>('SlackInstall', schema);
}

export function createSlackInstallGenerationModel(
  mongoose: typeof import('mongoose'),
): Model<SlackInstallGeneration> {
  const schema = new Schema<SlackInstallGeneration>({
    tenantId: String,
    partition: { type: String, required: true },
    appId: { type: String, required: true },
    revision: { type: String, required: true },
    writes: { type: Number, required: true, default: 0 },
    clientId: String,
    name: { type: String, trim: true, maxlength: 100 },
    encryptedClientSecret: { type: String, select: false },
    encryptedSigningSecret: { type: String, select: false },
    secretSavedAt: Date,
    eventsVerifiedAt: Date,
    ownerTenant: String,
    unchecked: Boolean,
    claimExpiresAt: Date,
  });
  schema.index({ partition: 1, appId: 1 }, { unique: true });
  schema.index({ appId: 1 });
  schema.index({ unchecked: 1 }, { sparse: true });
  applyTenantIsolation(schema);
  return (
    mongoose.models.SlackInstallGeneration ??
    mongoose.model<SlackInstallGeneration>('SlackInstallGeneration', schema)
  );
}

export function createSlackSetupModel(
  mongoose: typeof import('mongoose'),
): Model<SlackSetupRecord> {
  const schema = new Schema<SlackSetupRecord>({
    tenantId: String,
    partition: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    checks: {
      type: [
        new Schema(
          {
            at: { type: Date, required: true },
            timestamp: { type: String, required: true },
            signature: { type: String, required: true },
            body: { type: String, required: true },
          },
          { _id: false },
        ),
      ],
      default: undefined,
    },
  });
  schema.index({ partition: 1 }, { unique: true });
  schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  applyTenantIsolation(schema);
  return mongoose.models.SlackSetup ?? mongoose.model<SlackSetupRecord>('SlackSetup', schema);
}
