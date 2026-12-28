import { ContentTypes, ErrorTypes } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { A2AStoredMessage } from './turn';
import type { A2AFileHost } from './files';
import type { A2ARunInput } from './run';
import type { A2ATurn } from './model';
import { resolveTitleConfig } from '~/endpoints/config/providers';
import { getCustomEndpointConfig } from '~/app/config';
import { getA2ABinding, isA2AAgent } from './context';
import { readChatTurnState } from '../chat/state';
import { hasRevisedA2AAnswer } from './run';
import { createA2AChatTurn } from './turn';

type Lookup = Parameters<typeof getA2ABinding>;

/** What the chat knows of the turn it runs. */
export interface A2AChatOptions {
  agent?: Lookup[0] & { endpoint?: string | null };
  req?: {
    body?: { isTemporary?: boolean };
    config?: AppConfig;
  };
  a2aFiles?: A2AFileHost;
}

const MAX_TITLE_CHARS = 60;

const getAgentsConfig = ({ req }: A2AChatOptions): Lookup[1] => req?.config?.endpoints?.agents;

/** Whether the turn is a remote agent's: unpriced, and none of our models may read it. */
export const isA2ATurn = (options: A2AChatOptions): boolean =>
  isA2AAgent(options.agent, getAgentsConfig(options));

/** Whether a model of ours may put labels on the turn's work. They are sent to a live stream. */
export const canLabelTurn = (
  options: A2AChatOptions,
  streamId: string | null | undefined,
): streamId is string => Boolean(streamId) && !isA2ATurn(options);

/** What a pause records as held. Nothing is for a remote agent, so no balance stops the answer. */
export const readHeldCredits = (options: A2AChatOptions): number | undefined =>
  isA2ATurn(options) ? 0 : readChatTurnState(options.req).heldCredits;

/** What the chat hands to `createRun` for a remote agent, whether it is the run's or a subagent. */
export function createA2ARunOptions(
  options: A2AChatOptions,
  {
    rows,
    contextMeta,
    onContext,
  }: {
    /** Absent when a paused run goes on, which has its message already. */
    rows?: readonly A2AStoredMessage[];
    contextMeta?: Parameters<typeof createA2AChatTurn>[0]['contextMeta'];
    onContext: NonNullable<A2ARunInput['onContext']>;
  },
): {
  a2aTurn?: A2ATurn;
  a2aFiles?: A2AFileHost;
  a2aSteps?: boolean;
  onA2AContext?: () => void;
} {
  const binding = getA2ABinding(options.agent, getAgentsConfig(options));
  const shared = { a2aFiles: options.a2aFiles, a2aSteps: true };
  if (!binding) return shared;
  return {
    ...shared,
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

/** The same switch as for any other agent, which is the one of its endpoint. */
function allowsTitle({ agent, req }: A2AChatOptions): boolean {
  if (req?.body?.isTemporary) return false;
  const appConfig = req?.config;
  const endpoint = agent?.endpoint ?? '';
  const customEndpointConfig = getCustomEndpointConfig({ endpoint, appConfig });
  return resolveTitleConfig({ appConfig, endpoint, customEndpointConfig }).titleConvo !== false;
}

/** The title of a remote agent's chat, if it gets one. Nothing for any other agent's. */
export function resolveA2ATitle(
  options: A2AChatOptions,
  text: string,
): { title?: string } | undefined {
  if (!isA2ATurn(options)) return undefined;
  return allowsTitle(options) ? { title: createA2ATitle(text) } : {};
}
