import { Model } from 'mongoose';
import type * as t from '~/types';
import clipModelSampleSchema from '~/schema/clipModelSample';

/** Platform-wide data: no tenant isolation, one sample serves every user. */
export function createClipModelSampleModel(
  mongoose: typeof import('mongoose'),
): Model<t.IClipModelSample> {
  return (
    mongoose.models.ClipModelSample ||
    mongoose.model<t.IClipModelSample>('ClipModelSample', clipModelSampleSchema)
  );
}
