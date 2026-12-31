/** Keep the viewer's directories across quick agent switches. Changes in Settings
 * invalidate the same cache entries. */
export function directoryOptions(page: boolean) {
  return {
    cacheTime: page ? 60_000 : 0,
    staleTime: page ? 60_000 : 0,
    getNextPageParam: (last: { next?: string }, pages: { next?: string }[]) => {
      const cursor = last.next;
      if (!cursor || pages.some((part, i) => i < pages.length - 1 && part.next === cursor)) {
        return undefined;
      }
      return cursor;
    },
  };
}
