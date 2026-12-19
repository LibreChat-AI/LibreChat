import { useEffect } from 'react';
import { installIconMotion } from './controller';

export { useIconActivate } from './useIconActivate';
export type { UseIconActivateOptions, UseIconActivateResult } from './useIconActivate';

/** Mount once; only marked surfaces and explicitly marked portals animate. */
export function IconMotion(): null {
  useEffect(() => installIconMotion(document), []);
  return null;
}
