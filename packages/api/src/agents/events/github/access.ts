import { logger } from '@librechat/data-schemas';
import type { AccessCheck, AccessOptions } from '../access';
import type { App } from './app';
import { createAccessCheck } from '../access';
import { GitHubError } from './app';

/**
 * GitHub's write-access answers for routing: whether a login may push to a repository
 * (`owner/name`), asked through the app's installation. What is reused is only what GitHub
 * said about the account, which includes an account it does not know as a collaborator; an
 * installation GitHub refused, a question the app may not ask, a limit and an outage are all
 * asked again on the next event.
 *
 * A `GitHubError` is caught here and answered `unknown`, which the router treats as a refusal
 * of that one event; it is logged by its code and status only. Any other error is a defect and
 * is thrown.
 */
export function gitHubAccess(
  app: Pick<App, 'access'>,
  options: Omit<AccessOptions, 'key'>,
): AccessCheck {
  return createAccessCheck(
    async (installation, repo, login) => {
      try {
        const reply = await app.access(Number(installation), repo, login);
        return reply.ok ? reply.value.write : null;
      } catch (error) {
        if (!(error instanceof GitHubError)) throw error;
        logger.warn('[agents:events] GitHub write access could not be checked', {
          code: error.code,
          ...(error.status != null && { status: error.status }),
        });
        return null;
      }
    },
    {
      ...options,
      // GitHub compares repository names and logins without case.
      key: (installation, repo, login) =>
        `${installation}\n${repo.toLowerCase()}\n${login.toLowerCase()}`,
    },
  );
}
