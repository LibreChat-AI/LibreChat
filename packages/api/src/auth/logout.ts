import type { SessionMethods } from '@librechat/data-schemas';
import type { SafeErrorMetadata } from '../utils/errors';
import { getSafeErrorMetadata } from '../utils/errors';
import { getRefreshGraceMs } from './rotation';

type UserIdentifier = string | { toString(): string };

interface LogoutRequest {
  user: { _id: UserIdentifier };
  session?: { destroy: () => unknown } | null;
}

export interface LogoutResult {
  status: number;
  message: string;
}

interface LogoutDependencies extends Pick<SessionMethods, 'findSession' | 'deleteSession'> {
  logger: {
    error(message: string, metadata: SafeErrorMetadata): void;
    debug(message: string, metadata: SafeErrorMetadata): void;
  };
}

/**
 * Ends the refresh session a logout presents. Tabs share one refresh cookie, so the logout can
 * carry a token another tab's refresh replaced a moment earlier; the lookup takes the same grace
 * window the refresh route does, or a logout racing a refresh would leave the session alive.
 */
export function createLogoutUser(
  deps: LogoutDependencies,
): (req: LogoutRequest, refreshToken?: string) => Promise<LogoutResult> {
  return async (req, refreshToken) => {
    try {
      const session = await deps.findSession(
        { userId: String(req.user._id), refreshToken },
        { lean: true, graceMs: getRefreshGraceMs() },
      );

      if (session) {
        try {
          await deps.deleteSession({ sessionId: session._id });
        } catch (error) {
          deps.logger.error('[logoutUser] Failed to delete session.', getSafeErrorMetadata(error));
          return { status: 500, message: 'Failed to delete session.' };
        }
      }

      try {
        req.session?.destroy();
      } catch (error) {
        deps.logger.debug('[logoutUser] Failed to destroy session.', getSafeErrorMetadata(error));
      }

      return { status: 200, message: 'Logout successful' };
    } catch (error) {
      deps.logger.error('[logoutUser] Failed to log out.', getSafeErrorMetadata(error));
      return { status: 500, message: 'Failed to logout.' };
    }
  };
}
