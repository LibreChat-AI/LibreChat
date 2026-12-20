import { Schema } from 'mongoose';
import {
  connectionKinds,
  connectionStatuses,
  connectionHookNeeds,
  connectionProviders,
  WEBHOOK_SECRETS_MAX,
  CONNECTION_NAME_MAX_LENGTH,
} from 'librechat-data-provider';
import type {
  ConnectionHookStatus,
  ConnectionHookError,
  ConnectionHookNeed,
  ConnectionStatus,
  Connection,
} from 'librechat-data-provider';
import type { Model } from 'mongoose';
import { applyTenantIsolation } from './plugins/tenantIsolation';

/** One of a webhook source's secrets as stored: encrypted, and when it was added. */
export interface SealedSecret {
  value: string;
  createdAt: Date;
}

/**
 * A connection as stored. Neither field below is ever returned.
 *
 * `stateAt` is when the provider was asked for the install's state that `status` last
 * recorded: a later answer is applied only when it was asked for later still, so answers that
 * arrive out of order cannot undo a newer one.
 *
 * `secrets` are a webhook source's own, oldest first: one, or two while one is being replaced.
 * An install has none. The path is not selected unless a query asks for it by name, so a read
 * that does not verify a delivery never loads them.
 */
export type ConnectionRecord = Connection & {
  stateAt?: Date;
  providerStatus?: ConnectionStatus;
  operatorSuspended?: boolean;
  secrets?: SealedSecret[];
  /**
   * A webhook source's numbered place among its tenant's sources. A unique index refuses a
   * second taker of a place, so concurrent adds cannot hold more sources than the tenant may.
   * An install has none.
   */
  slot?: number;
  /**
   * When the connection was given its first owner and shared with its tenant. Set once and
   * never cleared, so a connection whose owner is later deleted is not shared out again.
   */
  adoptedAt?: Date;
  /** When a replica claimed its adoption; a claim older than the lease is taken over. */
  adoptingAt?: Date;
  credentials?: StoredCredentials;
  /** A token connection's token, encrypted. Never selected unless asked for, never returned. */
  token?: string;
  /** A token connection's webhooks, as its last reconcile left them. */
  hooks?: StoredHook[];
  /** When a token connection's webhooks were last reconciled; the oldest go first. */
  hooksAt?: Date;
  /**
   * A token connection's wanted revision: every change to what its webhooks must be (a
   * subscription saved or removed, the connection to be removed) adds one. The reconcile job
   * works until `applied` reaches it.
   */
  desired?: number;
  /** The revision the reconcile job last brought the webhooks in line with. */
  applied?: number;
  /** A token connection being removed; see `Connection.removing`. */
  removing?: boolean;
  /** The `IntegrationAccount` id backing a converted `github_token` connection. */
  integration?: string;
  /**
   * When a removal last deleted the webhooks it knew of. The record is kept as a tombstone until a
   * sweep after a grace period finds none left by address, so a webhook a pass still in flight
   * made meanwhile is found and deleted too.
   */
  removedAt?: Date;
};

/**
 * One of a token connection's webhooks as stored: where it is (`owner/name`, or an
 * organization's login), GitHub's id for it once made, the address it posts to, the events it
 * delivers, and how it stands. The address is kept so a webhook whose id was never learned is
 * still found after the deployment's own address changes.
 */
export interface StoredHook {
  target: string;
  id?: number;
  url?: string;
  events: string[];
  status: ConnectionHookStatus;
  error?: ConnectionHookError;
  /** What the token lacks for a `forbidden` one, where GitHub said. */
  need?: ConnectionHookNeed;
}

/**
 * The tokens an install that acts as an app holds, such as a Linear workspace's: the access and
 * refresh tokens encrypted, a digest of the refresh token so a refresh can be applied only by
 * the one who spent it, when the access token lapses, the scopes granted, and the app's own
 * user in that install. Never selected unless asked for, and never returned.
 */
export interface StoredCredentials {
  access: string;
  refresh: string;
  /** SHA-256 of the refresh token in the clear, in hex. */
  spent: string;
  expiresAt: Date;
  scopes: string[];
  /** The app's own user in the install, which its events are recognised by. */
  user?: string;
  /**
   * When a renewal that failed may be tried again. Until then the install is left out of the
   * renewals to make, so one that keeps failing does not hold back the others.
   */
  retryAt?: Date;
  /** Renewals in a row that failed since the tokens were last saved; it times the next try. */
  failures?: number;
  /**
   * When the first of the renewals in a row whose outcome was lost was sent: the request may
   * have reached the provider and replaced the tokens. A provider that lets the same refresh
   * token recover them for a while after (Linear: 30 minutes) times its tries from it.
   */
  lostAt?: Date;
}

export function createAgentEventConnectionModel(
  mongoose: typeof import('mongoose'),
): Model<ConnectionRecord> {
  const existing = mongoose.models.AgentEventConnection as Model<ConnectionRecord> | undefined;
  if (existing) return existing;
  const schema = new Schema<ConnectionRecord>(
    {
      id: { type: String, required: true },
      tenantId: String,
      provider: { type: String, enum: connectionProviders, required: true },
      kind: { type: String, enum: connectionKinds },
      installation: { type: String, required: true },
      account: {
        id: { type: String, required: true },
        name: { type: String, required: true },
      },
      name: { type: String, maxlength: CONNECTION_NAME_MAX_LENGTH },
      status: { type: String, enum: connectionStatuses, required: true },
      stateAt: Date,
      providerStatus: { type: String, enum: connectionStatuses },
      operatorSuspended: Boolean,
      secrets: {
        type: [
          new Schema<SealedSecret>(
            {
              value: { type: String, required: true },
              createdAt: { type: Date, required: true },
            },
            { _id: false },
          ),
        ],
        // An install has no such path at all, as before this field existed.
        default: undefined,
        select: false,
        validate: (list?: SealedSecret[]) =>
          list == null || (list.length >= 1 && list.length <= WEBHOOK_SECRETS_MAX),
      },
      slot: { type: Number, min: 0 },
      adoptedAt: Date,
      adoptingAt: Date,
      createdBy: { type: String, required: true },
      credentials: {
        type: new Schema<StoredCredentials>(
          {
            access: { type: String, required: true },
            refresh: { type: String, required: true },
            spent: { type: String, required: true },
            expiresAt: { type: Date, required: true },
            scopes: { type: [String], default: undefined },
            user: String,
            retryAt: Date,
            failures: { type: Number, min: 0 },
            lostAt: Date,
          },
          { _id: false },
        ),
        select: false,
        default: undefined,
      },
      token: { type: String, select: false },
      hooks: {
        type: [
          new Schema<StoredHook>(
            {
              target: { type: String, required: true },
              id: Number,
              url: String,
              events: { type: [String], default: undefined },
              status: { type: String, enum: ['active', 'pending', 'failed'], required: true },
              error: {
                type: String,
                enum: ['forbidden', 'missing', 'credential', 'limited', 'unavailable'],
              },
              need: { type: String, enum: [...connectionHookNeeds] },
            },
            { _id: false },
          ),
        ],
        default: undefined,
      },
      hooksAt: Date,
      desired: { type: Number, min: 0 },
      applied: { type: Number, min: 0 },
      removing: Boolean,
      removedAt: Date,
      integration: String,
    },
    { timestamps: true },
  );
  // An ingress URL names a connection before any tenant is known, so the id is unique
  // across tenants.
  schema.index({ id: 1 }, { unique: true });
  // A provider sends one stream per install. The tenant it belongs to must be unambiguous.
  schema.index({ provider: 1, installation: 1 }, { unique: true });
  schema.index({ tenantId: 1, createdAt: -1 });
  // One source per numbered place in a tenant. Only sources hold a place, so the index
  // covers no install.
  schema.index(
    { tenantId: 1, slot: 1 },
    { unique: true, partialFilterExpression: { slot: { $exists: true } } },
  );
  // The installs whose access token lapses soonest, for the job that renews them.
  schema.index({ provider: 1, 'credentials.expiresAt': 1 });
  // The installs recovering a renewal whose answer was lost, by when each is tried again. Few
  // are ever in this state, and the job reads the soonest after every pass.
  schema.index(
    { provider: 1, 'credentials.retryAt': 1 },
    { partialFilterExpression: { 'credentials.lostAt': { $exists: true } } },
  );
  // Token connections by when their webhooks were last reconciled, for the pass that keeps them.
  schema.index({ kind: 1, hooksAt: 1 }, { partialFilterExpression: { kind: 'github_token' } });
  // Only live, account-backed connections explicitly set removing to false.
  schema.index(
    { tenantId: 1, createdBy: 1, integration: 1 },
    {
      unique: true,
      partialFilterExpression: {
        kind: 'github_token',
        integration: { $exists: true },
        removing: false,
      },
    },
  );
  // Converted token connections by the IntegrationAccount they point to, within a tenant.
  schema.index(
    { tenantId: 1, integration: 1 },
    { partialFilterExpression: { integration: { $exists: true } } },
  );
  applyTenantIsolation(schema);
  return mongoose.model<ConnectionRecord>('AgentEventConnection', schema);
}
