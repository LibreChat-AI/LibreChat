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
  createdAt?: Date;
  updatedAt?: Date;
}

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
      provider: { type: String, enum: integrationProviders, required: true },
      host: { type: String, required: true },
      account: {
        type: new Schema<IntegrationProviderAccount>(
          {
            id: { type: String, required: true, maxlength: INTEGRATION_ACCOUNT_ID_MAX_LENGTH },
            login: { type: String, maxlength: INTEGRATION_PROFILE_FIELD_MAX_LENGTH },
            name: { type: String, maxlength: INTEGRATION_PROFILE_FIELD_MAX_LENGTH },
            avatar: { type: String, maxlength: INTEGRATION_PROFILE_FIELD_MAX_LENGTH },
          },
          { _id: false },
        ),
        required: true,
      },
      client: { type: String, enum: integrationClients, required: true },
      clientId: { type: String, maxlength: INTEGRATION_PROFILE_FIELD_MAX_LENGTH },
      credential: {
        type: new Schema<IntegrationCredentialRef>(
          {
            type: { type: String, enum: integrationTokenTypes, required: true },
            scope: { type: String, required: true },
            identifier: { type: String, required: true },
          },
          { _id: false },
        ),
        required: true,
        select: false,
      },
      scopes: { type: [String], default: [] },
      features: {
        type: flagFields(),
        default: () => ({ pulls: false, events: false, tools: false }),
      },
      defaults: {
        type: flagFields(),
        default: () => ({ pulls: false, events: false, tools: false }),
      },
      status: { type: String, enum: integrationAccountStatuses, required: true, default: 'active' },
      reason: { type: String, enum: integrationAccountReasons },
      checkedAt: Date,
    },
    { timestamps: true },
  );

  schema.index({ id: 1 }, { unique: true });
  schema.index(
    { tenantId: 1, user: 1, provider: 1, host: 1, 'account.id': 1 },
    { unique: true, name: 'unique_user_provider_account' },
  );
  for (const feature of integrationFeatures) {
    schema.index(
      { tenantId: 1, user: 1, provider: 1, host: 1 },
      {
        unique: true,
        name: `unique_default_${feature}`,
        partialFilterExpression: { [`defaults.${feature}`]: true },
      },
    );
  }
  schema.index({ tenantId: 1, user: 1, updatedAt: -1 });

  applyTenantIsolation(schema);
  return mongoose.model<IntegrationAccountRecord>('IntegrationAccount', schema);
}
