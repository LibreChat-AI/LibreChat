import { Model } from 'mongoose';
import type { ISkillRevisionDocument } from '~/types/skillRevision';
import { applyTenantIsolation } from '~/models/plugins/tenantIsolation';
import skillRevisionSchema from '~/schema/skillRevision';

export function createSkillRevisionModel(
  mongoose: typeof import('mongoose'),
): Model<ISkillRevisionDocument> {
  applyTenantIsolation(skillRevisionSchema);
  return (
    mongoose.models.SkillRevision ||
    mongoose.model<ISkillRevisionDocument>('SkillRevision', skillRevisionSchema)
  );
}
