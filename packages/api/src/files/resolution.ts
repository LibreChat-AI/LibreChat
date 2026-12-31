import { EModelEndpoint } from 'librechat-data-provider';
import type { PictureFit } from './pictures';

/** How large images are stored: by a named step, by a share of their size, or by their longest side. */
export type ImageGenerationResolution = 'low' | 'high' | { percentage?: number; px?: number };

/** What `resolution` allows: `high` has a shorter long side for Anthropic. */
export function fitResolution(
  resolution: ImageGenerationResolution,
  endpoint?: string,
): PictureFit {
  if (resolution === 'low') {
    return { to: 'box', width: 512, height: 512 };
  }
  if (resolution === 'high') {
    return { to: 'high', longest: endpoint === EModelEndpoint.anthropic ? 1568 : 2000 };
  }
  const { percentage, px } = resolution ?? {};
  if (typeof percentage === 'number') {
    return { to: 'percentage', percentage };
  }
  if (typeof px === 'number') {
    return { to: 'box', width: px, height: px };
  }
  throw new Error('Invalid resolution parameter');
}
