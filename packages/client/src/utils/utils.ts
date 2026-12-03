// ESM utility functions
import { clsx } from 'clsx';
import { extendTailwindMerge } from 'tailwind-merge';
import type { ClassValue } from 'clsx';

/**
 * tailwind-merge only knows Tailwind's stock radius scale, so the preset's
 * `rounded-button` would otherwise sit beside a caller's `rounded-*` and the
 * winner would fall to CSS emission order, where `rounded-2xl`, `rounded-3xl`
 * and arbitrary `rounded-[..]` land before it. Registering the key puts it in
 * the rounded group: the last radius passed to `cn` wins.
 */
const twMerge = extendTailwindMerge({
  theme: {
    borderRadius: ['button'],
  },
});

export const cn = (...inputs: ClassValue[]): string => {
  return twMerge(clsx(inputs));
};
