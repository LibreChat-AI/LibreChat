import { MAX_AGENT_EVENT_ACTOR_ENCODING_LENGTH } from '@librechat/data-schemas';
import type { IAgentEventActorContextMeta } from '@librechat/data-schemas';
import { isAgentFadingTier, isAgentFadingTierEntries } from './fading';
import { readA2AContext } from './a2a/context';

/**
 * The known fields of a stored context record. Calibration and fading that make no sense are an
 * error. A tie to a remote agent that is not usable is dropped: that agent then starts afresh.
 */
export function normalizeContextMeta(
  contextMeta: IAgentEventActorContextMeta | null | undefined,
): IAgentEventActorContextMeta | undefined {
  if (contextMeta == null) return undefined;
  const { calibrationRatio, encoding, fading, fadingTiers } = contextMeta;
  if (
    !Number.isFinite(calibrationRatio) ||
    calibrationRatio < 0.5 ||
    calibrationRatio > 5 ||
    (encoding != null &&
      (typeof encoding !== 'string' ||
        encoding.length === 0 ||
        encoding.length > MAX_AGENT_EVENT_ACTOR_ENCODING_LENGTH))
  ) {
    throw new RangeError('Event actor context calibration is invalid');
  }
  if (fading != null && !isAgentFadingTier(fading)) {
    throw new RangeError('Event actor context fading tier is invalid');
  }
  if (fadingTiers != null && !isAgentFadingTierEntries(fadingTiers)) {
    throw new RangeError('Event actor context fading tiers are invalid');
  }
  const a2a = readA2AContext(contextMeta.a2a);
  return {
    calibrationRatio,
    ...(encoding == null ? {} : { encoding }),
    ...(fading == null ? {} : { fading }),
    ...(fadingTiers == null ? {} : { fadingTiers }),
    ...(a2a == null ? {} : { a2a }),
  };
}
