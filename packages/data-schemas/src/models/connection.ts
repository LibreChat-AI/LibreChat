import { Schema } from 'mongoose';
import {
  connectionStatuses,
  connectionProviders,
  WEBHOOK_SECRETS_MAX,
  CONNECTION_NAME_MAX_LENGTH,
} from 'librechat-data-provider';
import type { Connection } from 'librechat-data-provider';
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
export type ConnectionRecord = Connection & { stateAt?: Date; secrets?: SealedSecret[] };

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
      installation: { type: String, required: true },
      account: {
        id: { type: String, required: true },
        name: { type: String, required: true },
      },
      name: { type: String, maxlength: CONNECTION_NAME_MAX_LENGTH },
      status: { type: String, enum: connectionStatuses, required: true },
      stateAt: Date,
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
      createdBy: { type: String, required: true },
    },
    { timestamps: true },
  );
  // An ingress URL names a connection before any tenant is known, so the id is unique
  // across tenants.
  schema.index({ id: 1 }, { unique: true });
  // A provider sends one stream per install. The tenant it belongs to must be unambiguous.
  schema.index({ provider: 1, installation: 1 }, { unique: true });
  schema.index({ tenantId: 1, createdAt: -1 });
  applyTenantIsolation(schema);
  return mongoose.model<ConnectionRecord>('AgentEventConnection', schema);
}
