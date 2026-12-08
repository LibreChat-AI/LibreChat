import { createStorageAtom } from '~/store/jotai-utils';

/** Persisted IDs of non-persistable site banners dismissed by the user. */
export const dismissedBannersAtom = createStorageAtom<string[]>('hideBannerHint', []);
