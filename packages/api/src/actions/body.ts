import type { ActionMetadata } from 'librechat-data-provider';
import type { ActionToolLike } from './tools';

export type ActionSaveBody = {
  functions: ActionToolLike[];
  metadata: ActionMetadata;
  action_id?: string;
};

export type ParsedActionSaveBody =
  | { ok: true; value: ActionSaveBody }
  | { ok: false; error: { message: string } };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Checks the shape an action save reads before any of it is used. */
export function parseActionSaveBody(body: unknown): ParsedActionSaveBody {
  const input: Record<string, unknown> = isObject(body) ? body : {};
  const { functions, metadata, action_id } = input;
  if (!Array.isArray(functions) || functions.length === 0 || !functions.every(isObject)) {
    return { ok: false, error: { message: 'No functions provided' } };
  }
  if (!isObject(metadata) || (metadata.domain != null && typeof metadata.domain !== 'string')) {
    return { ok: false, error: { message: 'Invalid metadata' } };
  }
  return {
    ok: true,
    value: {
      functions: functions as ActionToolLike[],
      metadata: metadata as ActionMetadata,
      action_id: action_id as string | undefined,
    },
  };
}
