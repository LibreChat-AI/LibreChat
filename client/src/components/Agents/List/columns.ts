import type { Layout } from './types';

// Measure the list itself so the columns fold when the sidebar opens.
export const columns = (layout: Layout) =>
  layout === 'all'
    ? 'grid grid-cols-1 items-start gap-x-4 @min-[60rem]:items-center px-2 @xl:grid-cols-[minmax(0,1fr)_7rem_5rem_7rem] @min-[60rem]:grid-cols-[minmax(13rem,0.75fr)_minmax(0,1.25fr)_8rem_9rem_7rem_5rem_7rem]'
    : 'grid grid-cols-1 items-start gap-x-4 @min-[60rem]:items-center px-2 @xl:grid-cols-[minmax(0,1fr)_7rem_7rem] @min-[60rem]:grid-cols-[minmax(15rem,0.7fr)_minmax(0,1.3fr)_9rem_10rem_7rem_7rem]';

/** Shown only where every column fits. */
export const WIDE = 'hidden @min-[60rem]:block';

export const MIDDLE = 'hidden @xl:block';
/** Under the name instead, until every column fits. */
export const FOLDED = '@min-[60rem]:hidden';
