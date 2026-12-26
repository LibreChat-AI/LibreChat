import type { StoredContentPart } from './types/content';
import { ContentTypes } from './types/runs';
import { ErrorTypes } from './config';

/**
 * The one tool name under which a step of a remote A2A agent is stored and shown. It is no tool:
 * nothing runs it. The name that the remote agent gave is only in the arguments, so that it can
 * never pass for a tool of ours.
 */
export const A2A_STEP_TOOL = 'a2a_step';

/** Stores what a remote A2A agent returned. Ours, not the agent's: it only shows up in the chat. */
export const A2A_FILES_TOOL = 'a2a_files';

/** Attachment type for a returned A2A file that could not be stored. */
export const A2A_DROPPED_FILE_TYPE = 'a2a_dropped_file';

export type A2ADroppedFileReason =
  | 'too_large'
  | 'total_limit'
  | 'type_not_allowed'
  | 'fetch_failed'
  | 'store_failed';

export interface A2ADroppedFile {
  filename: string;
  reason: A2ADroppedFileReason;
}

/** The arguments of such a call. All of it but `host` is the remote agent's text. */
export interface A2AStepArgs {
  /** The remote tool. Empty when the remote agent did not name it. */
  tool: string;
  host?: string;
  input: string;
  /** What was too long to be kept whole. */
  cut?: Array<'input' | 'output'>;
}

/** The arguments for somebody who should not learn where the remote agent runs. */
export function hideA2AStepHost(args: unknown): string {
  try {
    const { host: _host, ...rest } = typeof args === 'string' ? JSON.parse(args) : Object(args);
    return JSON.stringify(rest);
  } catch {
    return '{}';
  }
}

type ErrorPart = Pick<StoredContentPart, 'type'> | { type?: string };

/**
 * Whether a part says that the answer failed. An error part can also be a note below an answer
 * that is complete: a remote agent changed what it had said before.
 */
export function isFailurePart(part: ErrorPart | null | undefined): boolean {
  if (part?.type !== ContentTypes.ERROR) return false;
  const error: unknown = Reflect.get(part, ContentTypes.ERROR);
  if (typeof error !== 'string') return true;
  try {
    return JSON.parse(error)?.type !== ErrorTypes.A2A_ANSWER_REVISED;
  } catch {
    return true;
  }
}
