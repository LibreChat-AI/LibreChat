import { defaultUrlTransform } from 'react-markdown';
import { stripSandboxScheme } from '../../core/media';

/**
 * react-markdown's `urlTransform` for chat messages. The default allows only
 * http/https/irc/mailto/xmpp and blanks anything else, so a
 * `sandbox:/mnt/data/...` destination would reach the renderer as `""`.
 * Reducing it to the bare path lets the anchor and image components resolve it
 * like a `/mnt/data/...` reference; every other URL gets the default screening.
 */
export function sandboxUrlTransform(url: string): string {
  return stripSandboxScheme(url) ?? defaultUrlTransform(url);
}
