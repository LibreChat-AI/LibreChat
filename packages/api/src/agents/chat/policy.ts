import type { DiscordTriggerRequest } from '~/channels/discord/ask';
import type { RunTrigger, Subject } from '../authority/trigger';
import { createTriggerExecutionContext } from '../authority/context';
import { applyDiscordAskMemoryPolicy } from '~/channels/discord/ask';
import { updateChatTurnState } from './state';
import { isTriggered } from './origin';

type PolicyRequest = Parameters<typeof createTriggerExecutionContext>[0] &
  DiscordTriggerRequest & { user: { personalization?: { memories?: boolean } } };

/** What the turn acts for, where a trigger started it. */
function readSubject(req: PolicyRequest, restored?: RunTrigger): Subject['kind'] | undefined {
  if (restored) return restored.subject?.kind;
  if (!isTriggered(req)) return;
  try {
    const source = createTriggerExecutionContext(req)?.source;
    return source?.type === 'trigger' ? source.subject?.kind : undefined;
  } catch {
    /** The run itself refuses a trigger that cannot be read. */
    return 'key';
  }
}

/**
 * Decides what a turn of the chat route may tell the model about the person: once its origin is
 * known, and again with the saved trigger of a paused run (`restored`), which the person's own
 * request then goes on with. Whoever holds the key that sent an event can get at the answer, so
 * they are its reader. The answer to an event of a subscription may be posted where it came from.
 */
export function applyTurnMemoryPolicy(req: PolicyRequest, restored?: RunTrigger): void {
  const isDiscord = applyDiscordAskMemoryPolicy(req, restored);
  const subject = readSubject(req, restored);
  updateChatTurnState(req, {
    reader: subject === 'key' ? 'key' : 'person',
    shared: isDiscord || subject === 'key' || subject === 'subscription',
  });
}
