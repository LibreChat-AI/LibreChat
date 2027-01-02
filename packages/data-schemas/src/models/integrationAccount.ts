import { Schema } from 'mongoose';
import {
  integrationClients,
  integrationFeatures,
  integrationProviders,
  integrationTokenTypes,
  integrationAccountReasons,
  integrationAccountStatuses,
  INTEGRATION_ACCOUNT_ID_MAX_LENGTH,
  INTEGRATION_PROFILE_FIELD_MAX_LENGTH,
} from 'librechat-data-provider';
import type {
  IntegrationProviderAccount,
  IntegrationCredentialRef,
  IntegrationFeatureFlags,
  IntegrationAccount,
} from 'librechat-data-provider';
import type { Model } from 'mongoose';
import { applyTenantIsolation } from './plugins/tenantIsolation';

export interface IntegrationAccountRecord
  extends Omit<IntegrationAccount, 'checkedAt' | 'createdAt' | 'updatedAt'> {
  credential: IntegrationCredentialRef;
  checkedAt?: Date;
  slot?: number;
  disconnecting?: boolean;
  claimedUntil?: Date;
  removalReady?: boolean;
  unreadableGrant?: boolean;
  createdAt?: Date;
  updatedAt?: Date;
}

const textField = { type: String, maxlength: INTEGRATION_PROFILE_FIELD_MAX_LENGTH };
const emptyFlags = () => ({ pulls: false, events: false, tools: false });
const flagFields = () =>
  new Schema<IntegrationFeatureFlags>(
    {
      pulls: { type: Boolean, default: false },
      events: { type: Boolean, default: false },
      tools: { type: Boolean, default: false },
    },
    { _id: false },
  );

export function createIntegrationAccountModel(
  mongoose: typeof import('mongoose'),
): Model<IntegrationAccountRecord> {
  const existing = mongoose.models.IntegrationAccount as
    | Model<IntegrationAccountRecord>
    | undefined;
  if (existing) return existing;

  const schema = new Schema<IntegrationAccountRecord>(
    {
      id: { type: String, required: true },
      tenantId: String,
      user: { type: String, required: true },
      disconnecting: Boolean,
      disconnectFailed: Boolean,
      removalReady: Boolean,
      unreadableGrant: Boolean,
      claimedUntil: Date,
      provider: { type: String, enum: integrationProviders, required: true },
      host: { type: String, required: true },
      account: {
        type: new Schema<IntegrationProviderAccount>(
          {
            id: { type: String, required: true, maxlength: INTEGRATION_ACCOUNT_ID_MAX_LENGTH },
            login: textField,
            name: textField,
            avatar: textField,
          },
          { _id: false },
        ),
        required: true,
      },
      client: { type: String, enum: integrationClients, required: true },
      clientId: textField,
      credential: {
        type: new Schema<IntegrationCredentialRef>(
          {
            type: { type: String, enum: integrationTokenTypes, required: true },
            scope: { type: String, required: true },
            identifier: { type: String, required: true },
            lineage: String,
            generation: String,
            legacyLineage: String,
          },
          { _id: false },
        ),
        required: true,
        select: false,
      },
      scopes: { type: [String], default: [] },
      features: { type: flagFields(), default: emptyFlags },
      defaults: { type: flagFields(), default: emptyFlags },
      status: { type: String, enum: integrationAccountStatuses, required: true, default: 'active' },
      reason: { type: String, enum: integrationAccountReasons },
      checkedAt: Date,
      slot: { type: Number, min: 0 },
    },
    { timestamps: true },
  );

  const key = { tenantId: 1, user: 1, provider: 1, host: 1 } as const;
  schema.index({ id: 1 }, { unique: true });
  schema.index({ ...key, 'account.id': 1 }, { unique: true, name: 'unique_user_provider_account' });
  schema.index(
    { ...key, slot: 1 },
    {
      unique: true,
      name: 'unique_user_provider_slot',
      partialFilterExpression: { slot: { $exists: true } },
    },
  );
  for (const feature of integrationFeatures) {
    schema.index(key, {
      unique: true,
      name: `unique_default_${feature}`,
      partialFilterExpression: { [`defaults.${feature}`]: true },
    });
  }
  schema.index({ tenantId: 1, user: 1, updatedAt: -1 });

  schema.index({ claimedUntil: 1 }, { partialFilterExpression: { disconnecting: true } });
  applyTenantIsolation(schema);
  return mongoose.model<IntegrationAccountRecord>('IntegrationAccount', schema);
}

/** A failed remote cleanup leaves a notice, never a credential or a provider profile. */
type Notice = { tenantId?: string; user: string; expiresAt: Date; id?: string };
export function createIntegrationNoticeModel(mongoose: typeof import('mongoose')): Model<Notice> {
  const existing = mongoose.models.IntegrationNotice as Model<Notice> | undefined;
  if (existing) return existing;
  const schema = new Schema<Notice>({
    tenantId: String,
    user: { type: String, required: true },
    expiresAt: { type: Date, expires: 0 },
    id: String,
  });
  schema.index({ tenantId: 1, user: 1 }, { unique: true });
  applyTenantIsolation(schema);
  return mongoose.model<Notice>('IntegrationNotice', schema);
}
