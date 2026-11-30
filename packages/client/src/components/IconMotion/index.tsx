import { useEffect } from 'react';
import { installIconMotion } from './controller';

/** Mount once; only marked surfaces and explicitly marked portals animate. */
export function IconMotion(): null {
  useEffect(() => installIconMotion(document), []);
  return null;
}
