import { ContentTypes, ErrorTypes } from 'librechat-data-provider';
import type { A2AStoredMessage } from './turn';
import type { A2AFileHost } from './files';
import type { A2ARunInput } from './run';
import type { A2ATurn } from './model';
import { hasRevisedA2AAnswer } from './run';
import { createA2AChatTurn } from './turn';
import { getA2ABinding } from './context';

type Lookup = Parameters<typeof getA2ABinding>;

const MAX_TITLE_CHARS = 60;

/** What the chat hands to `createRun` for a remote agent, and nothing for any other agent. */
export function createA2ARunOptions({
  rows,
  agent,
  files,
  endpoint,
  contextMeta,
  onContext,
}: {
  agent: Lookup[0];
  endpoint: Lookup[1];
  /** Absent when a paused run goes on, which has its message already. */
  rows?: readonly A2AStoredMessage[];
  files?: A2AFileHost;
  contextMeta?: Parameters<typeof createA2AChatTurn>[0]['contextMeta'];
  onContext: NonNullable<A2ARunInput['onContext']>;
}): { a2aTurn?: A2ATurn; a2aFiles?: A2AFileHost; onA2AContext?: () => void } {
  const binding = getA2ABinding(agent, endpoint);
  if (!binding) return {};
  return {
    a2aFiles: files,
    onA2AContext: onContext,
    ...(rows && { a2aTurn: createA2AChatTurn({ rows, binding, contextMeta }) }),
  };
}

/** Says below the answer that its end replaces what came before, when the remote agent did that. */
export function settleA2AAnswer(
  run: Parameters<typeof hasRevisedA2AAnswer>[0],
  contentParts: object[],
): void {
  if (!hasRevisedA2AAnswer(run)) return;
  const error = JSON.stringify({ type: ErrorTypes.A2A_ANSWER_REVISED });
  contentParts.push({ type: ContentTypes.ERROR, [ContentTypes.ERROR]: error });
}

/** The start of the user's message: a title model of ours must not read the conversation. */
export function createA2ATitle(text: string): string | undefined {
  const line = text.replace(/\s+/g, ' ').trim();
  if (line.length <= MAX_TITLE_CHARS) return line || undefined;
  const cut = line.slice(0, MAX_TITLE_CHARS);
  const space = cut.lastIndexOf(' ');
  return `${(space > MAX_TITLE_CHARS / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}
