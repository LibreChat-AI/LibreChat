import { Model } from 'mongoose';
import type * as t from '~/types';
import { applyTenantIsolation } from '~/models/plugins/tenantIsolation';
import clipProjectSchema from '~/schema/clipProject';

export function createClipProjectModel(mongoose: typeof import('mongoose')): Model<t.IClipProject> {
  applyTenantIsolation(clipProjectSchema);
  return (
    mongoose.models.ClipProject || mongoose.model<t.IClipProject>('ClipProject', clipProjectSchema)
  );
}
