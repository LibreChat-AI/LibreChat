import type { TAgentsEndpoint } from 'librechat-data-provider';
import type { KeepArtifactsConfig } from '@librechat/agents';

const DEFAULT_KEEP = 4;
/** Encoded characters of the kept pictures together, so that a paused run can still be stored. */
const MAX_CHARS = 4_000_000;
/**
 * Not a setting. A small copy is cheap, the 16 bounds what a stored state can hold, and `keep: 0`
 * switches both off.
 */
const MAX_PREVIEWS = 16;

/**
 * How long the model keeps seeing the pictures it opened with `read_file`. The request and the
 * stored state of a paused run must use the same answer. `undefined` shows each picture once.
 */
export function resolveKeptPictures(
  config: Partial<TAgentsEndpoint> | undefined,
): KeepArtifactsConfig | undefined {
  const images = config?.viewedPictures?.keep ?? DEFAULT_KEEP;
  if (images === 0) {
    return undefined;
  }
  /* Each departure makes the provider read the rest of the prompt anew, so two leave together. */
  return { images, chars: MAX_CHARS, dropAtOnce: images > 2 ? 2 : 1, previews: MAX_PREVIEWS };
}
