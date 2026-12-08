/** Complete the ACL grant before the newly created share is returned. */
export function createShareUnderLease<T>(
  create: () => Promise<T>,
  grant: (link: NonNullable<T>, fence: () => Promise<void>) => Promise<void>,
): (fence: () => Promise<void>) => Promise<T> {
  return async (fence) => {
    const link = await create();
    if (link != null) await grant(link, fence);
    return link;
  };
}

/** Recheck ownership after preparing the snapshot and after any ACL write. */
function fenceSharePublication(
  fence: () => Promise<void>,
  update?: () => Promise<void>,
): () => Promise<void> {
  return async () => {
    await fence();
    if (update) {
      await update();
      await fence();
    }
  };
}

export function updateShareUnderLease<T>(
  publish: (beforePublish: () => Promise<void>) => Promise<T>,
  update?: () => Promise<void>,
): (fence: () => Promise<void>) => Promise<T> {
  return (fence) => publish(fenceSharePublication(fence, update));
}
