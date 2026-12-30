import { SystemRoles } from 'librechat-data-provider';
import type * as t from '~/types/session';
import { signPayload, hashToken } from '~/crypto';
import logger from '~/config/winston';

export class SessionError extends Error {
  public code: string;

  constructor(message: string, code: string = 'SESSION_ERROR') {
    super(message);
    this.name = 'SessionError';
    this.code = code;
  }
}

export const ACTIVE_SESSION_EXISTS_CODE = 'ACTIVE_SESSION_EXISTS';

/** Default refresh token expiry: 7 days in milliseconds */
export const DEFAULT_REFRESH_TOKEN_EXPIRY = 1000 * 60 * 60 * 24 * 7;

/**
 * How long a rotated refresh token stays valid. Covers concurrent refreshes from several tabs
 * or requests that were sent with the same cookie before the rotated one arrived.
 */
export const REFRESH_TOKEN_REUSE_GRACE_MS = 1000 * 60;

// Factory function that takes mongoose instance and returns the methods
export function createSessionMethods(mongoose: typeof import('mongoose')) {
  /**
   * Creates a new session for a user. Non-admin users are limited to one active session;
   * admins can be logged in on any number of devices.
   */
  async function createSession(
    userId: string,
    options: t.CreateSessionOptions = {},
  ): Promise<t.SessionResult> {
    if (!userId) {
      throw new SessionError('User ID is required', 'INVALID_USER_ID');
    }

    const expiresIn = options.expiresIn ?? DEFAULT_REFRESH_TOKEN_EXPIRY;

    try {
      const Session = mongoose.models.Session;
      const existingSession = await Session.findOne({
        user: userId,
        expiration: { $gt: new Date() },
      }).lean();

      if (existingSession) {
        const user = await mongoose.models.User.findById(userId).select('role').lean<{
          role?: string;
        }>();
        if (user?.role !== SystemRoles.ADMIN) {
          throw new SessionError(
            'You are already logged in on one device. Logout to access in this device.',
            ACTIVE_SESSION_EXISTS_CODE,
          );
        }
      }
      const currentSession = new Session({
        user: userId,
        expiration: options.expiration || new Date(Date.now() + expiresIn),
      });

      const refreshToken = await generateRefreshToken(currentSession);

      currentSession.refreshTokenHash = await hashToken(refreshToken);

      await currentSession.save();

      return {
        session: currentSession,
        refreshToken,
      };
    } catch (error) {
      if (error instanceof SessionError) {
        throw error;
      }
      logger.error('[createSession] Error creating session:', error);
      throw new SessionError('Failed to create session', 'CREATE_SESSION_FAILED');
    }
  }

  /**~
   * Finds a session by various parameters
   */
  async function findSession(
    params: t.SessionSearchParams,
    options: t.SessionQueryOptions = { lean: true },
  ): Promise<t.ISession | null> {
    try {
      const Session = mongoose.models.Session;
      const query: Record<string, unknown> = {};

      if (!params.refreshToken && !params.userId && !params.sessionId) {
        throw new SessionError(
          'At least one search parameter is required',
          'INVALID_SEARCH_PARAMS',
        );
      }

      if (params.refreshToken) {
        const tokenHash = await hashToken(params.refreshToken);
        // Accept the current token, or the previous one while its grace window is open.
        query.$or = [
          { refreshTokenHash: tokenHash },
          {
            previousRefreshTokenHash: tokenHash,
            previousRefreshTokenValidUntil: { $gt: new Date() },
          },
        ];
      }

      if (params.userId) {
        query.user = params.userId;
      }

      if (params.sessionId) {
        const sessionId =
          typeof params.sessionId === 'object' &&
          params.sessionId !== null &&
          'sessionId' in params.sessionId
            ? (params.sessionId as { sessionId: string }).sessionId
            : (params.sessionId as string);
        if (!mongoose.Types.ObjectId.isValid(sessionId)) {
          throw new SessionError('Invalid session ID format', 'INVALID_SESSION_ID');
        }
        query._id = sessionId;
      }

      // Add expiration check to only return valid sessions
      query.expiration = { $gt: new Date() };

      const sessionQuery = Session.findOne(query);

      if (options.lean) {
        return (await sessionQuery.lean()) as t.ISession | null;
      }

      return await sessionQuery.exec();
    } catch (error) {
      logger.error('[findSession] Error finding session:', error);
      throw new SessionError('Failed to find session', 'FIND_SESSION_FAILED');
    }
  }

  /**
   * Updates session expiration
   */
  async function updateExpiration(
    session: t.ISession | string,
    newExpiration?: Date,
    options: t.UpdateExpirationOptions = {},
  ): Promise<t.ISession> {
    const expiresIn = options.expiresIn ?? DEFAULT_REFRESH_TOKEN_EXPIRY;

    try {
      const Session = mongoose.models.Session;
      const sessionDoc = typeof session === 'string' ? await Session.findById(session) : session;

      if (!sessionDoc) {
        throw new SessionError('Session not found', 'SESSION_NOT_FOUND');
      }

      sessionDoc.expiration = newExpiration || new Date(Date.now() + expiresIn);
      const updatedSession = await sessionDoc.save();
      await mongoose.models.User.updateOne(
        { _id: updatedSession.user, activeSessionId: updatedSession._id },
        { $set: { activeSessionExpiresAt: updatedSession.expiration } },
      );
      return updatedSession;
    } catch (error) {
      logger.error('[updateExpiration] Error updating session:', error);
      throw new SessionError('Failed to update session expiration', 'UPDATE_EXPIRATION_FAILED');
    }
  }

  /**
   * Deletes a session by refresh token or session ID
   */
  async function deleteSession(params: t.DeleteSessionParams): Promise<{ deletedCount?: number }> {
    try {
      const Session = mongoose.models.Session;
      if (!params.refreshToken && !params.sessionId) {
        throw new SessionError(
          'Either refreshToken or sessionId is required',
          'INVALID_DELETE_PARAMS',
        );
      }

      const query: Record<string, unknown> = {};

      if (params.refreshToken) {
        query.refreshTokenHash = await hashToken(params.refreshToken);
      }

      if (params.sessionId) {
        query._id = params.sessionId;
      }

      const deletedSession = await Session.findOneAndDelete(query).lean();

      if (!deletedSession) {
        logger.warn('[deleteSession] No session found to delete');
        return { deletedCount: 0 };
      }

      await releaseActiveSession(deletedSession.user.toString(), deletedSession._id.toString());

      return { deletedCount: 1 };
    } catch (error) {
      logger.error('[deleteSession] Error deleting session:', error);
      throw new SessionError('Failed to delete session', 'DELETE_SESSION_FAILED');
    }
  }

  /**
   * Deletes all sessions for a user
   */
  async function deleteAllUserSessions(
    userId: string | { userId: string },
    options: t.DeleteAllSessionsOptions = {},
  ): Promise<{ deletedCount?: number }> {
    try {
      const Session = mongoose.models.Session;
      if (!userId) {
        throw new SessionError('User ID is required', 'INVALID_USER_ID');
      }

      const userIdString =
        typeof userId === 'object' && userId !== null ? userId.userId : (userId as string);

      if (!mongoose.Types.ObjectId.isValid(userIdString)) {
        throw new SessionError('Invalid user ID format', 'INVALID_USER_ID_FORMAT');
      }

      const query: Record<string, unknown> = { user: userIdString };

      if (options.excludeCurrentSession && options.currentSessionId) {
        query._id = { $ne: options.currentSessionId };
      }

      const result = await Session.deleteMany(query);
      await mongoose.models.User.updateOne(
        { _id: userIdString },
        {
          $unset: {
            activeSessionId: '',
            activeSessionExpiresAt: '',
          },
        },
      );

      if (result.deletedCount && result.deletedCount > 0) {
        logger.debug(
          `[deleteAllUserSessions] Deleted ${result.deletedCount} sessions for user ${userIdString}.`,
        );
      }

      return result;
    } catch (error) {
      logger.error('[deleteAllUserSessions] Error deleting user sessions:', error);
      throw new SessionError('Failed to delete user sessions', 'DELETE_ALL_SESSIONS_FAILED');
    }
  }

  /**
   * Generates a refresh token for a session
   */
  async function generateRefreshToken(session: t.ISession): Promise<string> {
    if (!session || !session.user) {
      throw new SessionError('Invalid session object', 'INVALID_SESSION');
    }

    try {
      const expiresIn = session.expiration
        ? session.expiration.getTime()
        : Date.now() + DEFAULT_REFRESH_TOKEN_EXPIRY;

      if (!session.expiration) {
        session.expiration = new Date(expiresIn);
      }

      const refreshToken = await signPayload({
        payload: {
          id: session.user,
          sessionId: session._id,
        },
        secret: process.env.JWT_REFRESH_SECRET!,
        expirationTime: Math.floor((expiresIn - Date.now()) / 1000),
      });

      session.refreshTokenHash = await hashToken(refreshToken);
      await session.save();

      return refreshToken;
    } catch (error) {
      logger.error('[generateRefreshToken] Error generating refresh token:', error);
      throw new SessionError('Failed to generate refresh token', 'GENERATE_TOKEN_FAILED');
    }
  }

  /**
   * Atomically rotates the refresh token of a session, but only if the presented token is still
   * the current one. Returns null when the token was already rotated by a concurrent request,
   * in which case the caller should keep the existing cookie instead of issuing a new one.
   */
  async function rotateRefreshToken(
    session: t.ISession,
    presentedRefreshToken: string,
  ): Promise<string | null> {
    if (!session?._id || !session.user || !session.expiration) {
      throw new SessionError('Invalid session object', 'INVALID_SESSION');
    }

    try {
      const Session = mongoose.models.Session;
      const presentedHash = await hashToken(presentedRefreshToken);
      const refreshToken = await signPayload({
        payload: { id: session.user, sessionId: session._id },
        secret: process.env.JWT_REFRESH_SECRET!,
        expirationTime: Math.floor((session.expiration.getTime() - Date.now()) / 1000),
      });
      const newHash = await hashToken(refreshToken);

      const updated = await Session.findOneAndUpdate(
        { _id: session._id, refreshTokenHash: presentedHash, expiration: { $gt: new Date() } },
        {
          $set: {
            refreshTokenHash: newHash,
            previousRefreshTokenHash: presentedHash,
            previousRefreshTokenValidUntil: new Date(Date.now() + REFRESH_TOKEN_REUSE_GRACE_MS),
          },
        },
        { new: true },
      ).lean();

      return updated ? refreshToken : null;
    } catch (error) {
      logger.error('[rotateRefreshToken] Error rotating refresh token:', error);
      throw new SessionError('Failed to rotate refresh token', 'ROTATE_TOKEN_FAILED');
    }
  }

  /**
   * Counts active sessions for a user
   */
  async function countActiveSessions(userId: string): Promise<number> {
    try {
      const Session = mongoose.models.Session;
      if (!userId) {
        throw new SessionError('User ID is required', 'INVALID_USER_ID');
      }

      return await Session.countDocuments({
        user: userId,
        expiration: { $gt: new Date() },
      });
    } catch (error) {
      logger.error('[countActiveSessions] Error counting active sessions:', error);
      throw new SessionError('Failed to count active sessions', 'COUNT_SESSIONS_FAILED');
    }
  }

  async function releaseActiveSession(userId: string, sessionId: string): Promise<void> {
    await mongoose.models.User.updateOne(
      { _id: userId, activeSessionId: sessionId },
      {
        $unset: {
          activeSessionId: '',
          activeSessionExpiresAt: '',
        },
      },
    );
  }

  return {
    findSession,
    SessionError,
    deleteSession,
    createSession,
    updateExpiration,
    countActiveSessions,
    rotateRefreshToken,
    generateRefreshToken,
    deleteAllUserSessions,
  };
}

export type SessionMethods = ReturnType<typeof createSessionMethods>;
