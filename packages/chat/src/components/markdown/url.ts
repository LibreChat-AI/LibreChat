import { defaultUrlTransform } from 'react-markdown';
import type { Options } from 'react-markdown';
import { stripSandboxScheme } from '../../core/media';

/**
 * From 13.3 `mdast-util-to-hast` blanks a scheme it does not know before `urlTransform` sees
 * it. This leaves the address to `sandboxUrlTransform`, so pass the two together. The locked
 * version has no such option yet, hence the widened type.
 */
export const SCHEME_OPTIONS: NonNullable<Options['remarkRehypeOptions']> & {
  allowDangerousProtocol: boolean;
} = { allowDangerousProtocol: true };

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
