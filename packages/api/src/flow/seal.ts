import type { FlowSeal, FlowState } from './types';
import type { Sealer } from '~/crypto/sealer';
import { isPart, SEALED, openPart, sealPart } from '~/crypto/part';

interface Parts {
  /** Whether a field of the metadata is a credential. */
  metadata?: (field: string) => boolean;
  /** Whether a field of the result is a credential. */
  result: (field: string) => boolean;
}

/**
 * Keeps the credentials of the named flow types encrypted in the store, as one value beside the
 * fields that say how far the flow is. A process without a sealer reads those fields only.
 */
export function createFlowSeal(types: Readonly<Record<string, Parts>>, sealer?: Sealer): FlowSeal {
  const parts = new Map(Object.entries(types));
  return {
    async seal(state: FlowState): Promise<FlowState> {
      const secret = parts.get(state.type);
      if (!secret) return state;
      const { metadata, result } = state;
      return {
        ...state,
        ...(secret.metadata &&
          isPart(metadata) && { metadata: await sealPart(metadata, secret.metadata, sealer) }),
        ...(isPart(result) && { result: await sealPart(result, secret.result, sealer) }),
      };
    },
    async open(state: FlowState): Promise<FlowState> {
      const { metadata, result } = state;
      if (!(isPart(metadata) && SEALED in metadata) && !(isPart(result) && SEALED in result)) {
        return state;
      }
      return {
        ...state,
        ...(isPart(metadata) && { metadata: await openPart(metadata, sealer) }),
        ...(isPart(result) && { result: await openPart(result, sealer) }),
      };
    },
  };
}
