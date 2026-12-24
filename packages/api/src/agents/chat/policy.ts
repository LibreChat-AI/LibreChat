import type { DiscordTriggerRequest } from '~/channels/discord/ask';
import type { RunTrigger } from '../authority/trigger';
import type { MemoryReader } from './state';
import { createTriggerExecutionContext, getSourceKey } from '../authority/context';
import { applyDiscordAskMemoryPolicy } from '~/channels/discord/ask';
import { updateChatTurnState } from './state';
import { isTriggered } from './origin';

type PolicyRequest = Parameters<typeof createTriggerExecutionContext>[0] &
  DiscordTriggerRequest & { user: { personalization?: { memories?: boolean } } };

/** Whoever holds the key that sent an event can get at the answer, so they are its reader. */
function decideReader(req: PolicyRequest, restored?: RunTrigger): MemoryReader {
  if (restored) return restored.subject?.kind === 'key' ? 'key' : 'person';
  if (!isTriggered(req)) return 'person';
  try {
    return getSourceKey(createTriggerExecutionContext(req)) ? 'key' : 'person';
  } catch {
    /** The run itself refuses a trigger that cannot be read. */
    return 'key';
  }
}

/**
 * Decides what a turn of the chat route may tell the model about the person: once its origin is
 * known, and again with the saved trigger of a paused run (`restored`), which the person's own
 * request then goes on with.
 */
export function applyTurnMemoryPolicy(req: PolicyRequest, restored?: RunTrigger): void {
  applyDiscordAskMemoryPolicy(req, restored);
  updateChatTurnState(req, { reader: decideReader(req, restored) });
}
