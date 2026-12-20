import { Model } from 'mongoose';
import integrationSchema, { IIntegration } from '~/schema/integration';

/**
 * Creates or returns the Integration model using the provided mongoose instance and schema
 */
export function createIntegrationModel(mongoose: typeof import('mongoose')): Model<IIntegration> {
  return (
    mongoose.models.Integration || mongoose.model<IIntegration>('Integration', integrationSchema)
  );
}
