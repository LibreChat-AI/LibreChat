import mongoose from 'mongoose';
import { createSharedLinkModel } from '~/models/sharedLink';
import { createShareMethods } from './share';

describe('backfillSharedLinkFiles error handling', () => {
  const instance = new mongoose.Mongoose();
  const Share = createSharedLinkModel(instance);
  const methods = createShareMethods(instance);

  it('propagates operational failures instead of reporting a missing file', async () => {
    const failure = new Error('database connection unavailable');
    jest.spyOn(Share, 'findOne').mockImplementationOnce(() => {
      throw failure;
    });
    await expect(methods.backfillSharedLinkFiles('share', 'file')).rejects.toBe(failure);
  });

  it('returns null when the share really is missing', async () => {
    jest.spyOn(Share, 'findOne').mockReturnValueOnce({
      populate: () => ({ lean: async () => null }),
    } as unknown as ReturnType<typeof Share.findOne>);
    await expect(methods.backfillSharedLinkFiles('missing', 'file')).resolves.toBeNull();
  });
});
