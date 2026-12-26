import { logger } from '@librechat/data-schemas';
import type { CommandFailedEvent } from 'mongodb';

/** MongoDB's code for a command that the login may not send. */
const UNAUTHORIZED = 13;

/** A refusal repeats the command, which begins with its name and, in most cases, the collection. */
const REFUSED = /execute command \{ \w+: (?:"([^"]+)"|[^,]+, collection: "([^"]+)")/;

interface Commands {
  on: (event: 'commandFailed', listener: (failed: CommandFailedEvent) => void) => unknown;
}

/**
 * Logs, once for each command and collection, what MongoDB refuses this process for want of a
 * right (`rights.ts`). Whoever sent the command may go on without it, and then nothing else says
 * why a feature does not work. Only names are logged: the refusal also holds the query.
 */
export function logRefusals(client: Commands): void {
  const seen = new Set<string>();
  client.on('commandFailed', ({ commandName: command, failure }) => {
    if (!('code' in failure) || failure.code !== UNAUTHORIZED) return;
    const [, named, continued] = REFUSED.exec(failure.message) ?? [];
    const collection = named ?? continued ?? 'unknown';
    const name = `${command} ${collection}`;
    if (seen.has(name)) return;
    seen.add(name);
    logger.error('[agent host] The database login of agent runs has no right for a command', {
      command,
      collection,
    });
  });
}
