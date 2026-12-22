import type { SafeErrorMetadata } from '~/utils/errors';
import { getSafeErrorMetadata } from '~/utils/errors';
import { ProviderFailure } from './client';
import { DiscordKeyError } from './keys';

export interface DiscordErrorMetadata extends SafeErrorMetadata {
  /** The error class, e.g. `MongoServerError`; never its message. */
  readonly name?: string;
  /** A stable code, only for Discord errors whose codes are a closed set. */
  readonly code?: string;
}

/** Error class names only, such as `MongoServerError`, so no free text reaches the log. */
const className = /^[A-Z][A-Za-z0-9]{0,40}(?:Error|Failure)$/;

/** Safe metadata plus what tells one Discord failure from another in the logs. */
export function diagnose(error: unknown): DiscordErrorMetadata {
  const metadata = getSafeErrorMetadata(error);
  if (!(error instanceof Error)) return metadata;
  let name: unknown;
  try {
    name = error.name;
  } catch {
    // A throwing getter leaves the safe metadata.
  }
  const code =
    error instanceof DiscordKeyError || error instanceof ProviderFailure ? error.code : undefined;
  return {
    ...metadata,
    ...(typeof name === 'string' && className.test(name) && { name }),
    ...(code && { code }),
  };
}
