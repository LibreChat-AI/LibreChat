import { decryptV2, encryptV2 } from '@librechat/data-schemas';
import type { FlowSeal, FlowState } from './types';

type Part = Record<string, unknown>;

interface Parts {
  /** Whether a field of the metadata is a credential. */
  metadata?: (field: string) => boolean;
  /** Whether a field of the result is a credential. */
  result: (field: string) => boolean;
}

const SEALED = 'sealed';

const isPart = (value: unknown): value is Part =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Only the process that opens stored credentials has the key. */
const hasKey = (): boolean => Boolean(process.env.CREDS_KEY);

async function sealPart(part: Part, isSecret: (field: string) => boolean): Promise<Part> {
  const secrets: Part = {};
  const rest: Part = {};
  for (const [field, value] of Object.entries(part)) {
    if (value === undefined) continue;
    (field !== SEALED && isSecret(field) ? secrets : rest)[field] = value;
  }
  if (Object.keys(secrets).length === 0) return part;
  if (!hasKey()) throw new Error('This process cannot seal the credentials of a flow');
  return { ...rest, [SEALED]: await encryptV2(JSON.stringify(secrets)) };
}

async function openPart(part: Part): Promise<Part> {
  const { [SEALED]: sealed, ...rest } = part;
  if (typeof sealed !== 'string' || !hasKey()) return part;
  const secrets: unknown = JSON.parse(await decryptV2(sealed));
  return isPart(secrets) ? { ...rest, ...secrets } : rest;
}

/**
 * Keeps the credentials of the named flow types encrypted in the store, as one value beside the
 * fields that say how far the flow is. A process without `CREDS_KEY` reads those fields only.
 */
export function createFlowSeal(types: Readonly<Record<string, Parts>>): FlowSeal {
  const parts = new Map(Object.entries(types));
  return {
    async seal(state: FlowState): Promise<FlowState> {
      const secret = parts.get(state.type);
      if (!secret) return state;
      const { metadata, result } = state;
      return {
        ...state,
        ...(secret.metadata &&
          isPart(metadata) && { metadata: await sealPart(metadata, secret.metadata) }),
        ...(isPart(result) && { result: await sealPart(result, secret.result) }),
      };
    },
    async open(state: FlowState): Promise<FlowState> {
      const { metadata, result } = state;
      if (!(isPart(metadata) && SEALED in metadata) && !(isPart(result) && SEALED in result)) {
        return state;
      }
      return {
        ...state,
        ...(isPart(metadata) && { metadata: await openPart(metadata) }),
        ...(isPart(result) && { result: await openPart(result) }),
      };
    },
  };
}
