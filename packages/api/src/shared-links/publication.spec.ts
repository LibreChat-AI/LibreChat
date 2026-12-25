import { updateShareUnderLease } from './publication';

it('rejects publication when the history lease expires during ACL updates', async () => {
  let owned = true;
  const commit = jest.fn();
  const publish = updateShareUnderLease(
    async (beforePublish) => {
      await beforePublish();
      commit();
    },
    async () => {
      owned = false;
    },
  );
  await expect(
    publish(async () => {
      if (!owned) throw new Error('lost lease');
    }),
  ).rejects.toThrow('lost lease');
  expect(commit).not.toHaveBeenCalled();
});
