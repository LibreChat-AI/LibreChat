import { logger } from '@librechat/data-schemas';
import {
  PermissionBits,
  hasPermissions,
  TWO_FACTOR_ENROLLMENT_REQUIRED_CODE,
} from 'librechat-data-provider';
import type { IUser, AppConfig, AgentApiKeyBinding } from '@librechat/data-schemas';
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import type { Types } from 'mongoose';
import type { GetRemoteAgentPermissionsDeps } from './service';
import { isTwoFactorEnrollmentRequired } from '~/auth/twoFactor';
import { getRemoteAgentPermissions } from './service';
import { getSafeErrorMetadata } from '~/utils/errors';
import { isAgentOffered } from '~/modelSpecs/locks';

export interface ApiKeyAuthDependencies {
  validateAgentApiKey: (apiKey: string) => Promise<{
    userId: Types.ObjectId;
    keyId: Types.ObjectId;
    binding?: AgentApiKeyBinding;
    mcpStrict?: boolean;
    ownChatsOnly?: boolean;
  } | null>;
  validateBoundAgentApiKey?: (apiKey: string) => Promise<{
    userId: string;
    keyId: string;
    binding: AgentApiKeyBinding;
  } | null>;
  findUser: (query: { _id: string | Types.ObjectId }) => Promise<IUser | null>;
  isPrincipalActive: (userId: string) => Promise<boolean>;
  enrollmentRequired?: typeof isTwoFactorEnrollmentRequired;
  /** Required for any bound key. Missing or unknown grant handlers deny access. */
  authorizeBinding?: (input: {
    keyId: string;
    binding: AgentApiKeyBinding;
    user: IUser;
    request: Request;
  }) => Promise<boolean>;
}

export interface RemoteAgentAccessDependencies {
  getAgent: (query: {
    id: string;
  }) => Promise<{ _id: Types.ObjectId; [key: string]: unknown } | null>;
  getEffectivePermissions: GetRemoteAgentPermissionsDeps['getEffectivePermissions'];
}

export interface ApiKeyAuthRequest extends Request {
  user?: IUser & { id: string };
  config?: AppConfig;
  apiKeyId?: string;
  /** Set for a key issued to an integration. Such a key is not the owner's personal key. */
  apiKeyBound?: boolean;
  /** The key's own choice whether its runs need every MCP server; unset when it made none. */
  apiKeyMCPStrict?: boolean;
  /** The key reaches only chats in which it received an answer. Set when its owner chose so. */
  apiKeyOwnChatsOnly?: boolean;
}

export interface RemoteAgentAccessRequest extends ApiKeyAuthRequest {
  agent?: { _id: Types.ObjectId; [key: string]: unknown };
  agentPermissions?: number;
}

type AgentIdResolver = (req: RemoteAgentAccessRequest) => string | undefined;

export function createRequireApiKeyAuth(deps: ApiKeyAuthDependencies) {
  return async (
    req: ApiKeyAuthRequest,
    res: Response,
    next: NextFunction,
  ): Promise<Response | undefined> => {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        error: {
          message: 'Missing or invalid Authorization header. Expected: Bearer <api_key>',
          type: 'invalid_request_error',
          code: 'missing_api_key',
        },
      });
    }

    const apiKey = authHeader.slice(7);

    if (!apiKey || apiKey.trim() === '') {
      return res.status(401).json({
        error: {
          message: 'API key is required',
          type: 'invalid_request_error',
          code: 'missing_api_key',
        },
      });
    }

    try {
      const keyValidation =
        (await deps.validateAgentApiKey(apiKey)) ??
        (deps.authorizeBinding ? await deps.validateBoundAgentApiKey?.(apiKey) : null);

      if (!keyValidation) {
        return res.status(401).json({
          error: {
            message: 'Invalid API key',
            type: 'invalid_request_error',
            code: 'invalid_api_key',
          },
        });
      }

      const userId = keyValidation.userId.toString();
      const [user, principalActive] = await Promise.all([
        deps.findUser({ _id: keyValidation.userId }),
        deps.isPrincipalActive(userId),
      ]);

      if (!user) {
        return res.status(401).json({
          error: {
            message: 'User not found for this API key',
            type: 'invalid_request_error',
            code: 'invalid_api_key',
          },
        });
      }

      user.id = (user._id as Types.ObjectId).toString();
      /** Absent on the full document means a local user; `null` saves every group lookup a read. */
      user.idOnTheSource ??= null;
      if (
        keyValidation.binding &&
        !(await deps.authorizeBinding?.({
          keyId: String(keyValidation.keyId),
          binding: keyValidation.binding,
          user,
          request: req,
        }))
      ) {
        return res.status(403).json({
          error: {
            message: 'API key authority is unavailable',
            type: 'permission_error',
            code: 'api_key_authority_changed',
          },
        });
      }
      if (!principalActive) {
        return res.status(409).json({
          error: {
            message: 'Account deletion is in progress',
            type: 'invalid_request_error',
            code: 'account_deletion_in_progress',
          },
        });
      }
      /** A key outlives the enforcement switch, so it waits on enrollment like the owner's session. */
      if ((deps.enrollmentRequired ?? isTwoFactorEnrollmentRequired)(user)) {
        return res.status(403).json({
          error: {
            message: 'Two-factor authentication must be enabled for this account',
            type: 'permission_error',
            code: TWO_FACTOR_ENROLLMENT_REQUIRED_CODE,
          },
        });
      }
      req.user = user as IUser & { id: string };
      req.apiKeyId = String(keyValidation.keyId);
      if (keyValidation.binding) req.apiKeyBound = true;
      if ('mcpStrict' in keyValidation && keyValidation.mcpStrict != null)
        req.apiKeyMCPStrict = keyValidation.mcpStrict;
      if ('ownChatsOnly' in keyValidation && keyValidation.ownChatsOnly)
        req.apiKeyOwnChatsOnly = true;

      next();
    } catch (error) {
      logger.error('[requireApiKeyAuth] Error validating API key:', getSafeErrorMetadata(error));
      return res.status(500).json({
        error: {
          message: 'Internal server error during authentication',
          type: 'server_error',
          code: 'internal_error',
        },
      });
    }
  };
}

function createAgentAccessMiddleware(
  deps: RemoteAgentAccessDependencies,
  resolveAgentId: AgentIdResolver,
): RequestHandler {
  return async (baseReq, res, next): Promise<void> => {
    const req = baseReq as RemoteAgentAccessRequest;
    const agentId = resolveAgentId(req);

    if (typeof agentId !== 'string' || agentId.trim() === '') {
      res.status(400).json({
        error: {
          message: 'Model (agent ID) is required',
          type: 'invalid_request_error',
          code: 'missing_model',
        },
      });
      return;
    }

    try {
      const agent = isAgentOffered(req.config?.modelSpecs, agentId)
        ? await deps.getAgent({ id: agentId })
        : null;

      if (!agent) {
        res.status(404).json({
          error: {
            message: `Agent not found: ${agentId}`,
            type: 'invalid_request_error',
            code: 'model_not_found',
          },
        });
        return;
      }

      const userId = req.user?.id || '';

      const permissions = await getRemoteAgentPermissions(
        deps,
        userId,
        req.user?.role,
        agent._id,
        req.user?.idOnTheSource,
      );

      if (!hasPermissions(permissions, PermissionBits.VIEW)) {
        res.status(403).json({
          error: {
            message: `No remote access to agent: ${agentId}`,
            type: 'permission_error',
            code: 'access_denied',
          },
        });
        return;
      }

      req.agent = agent;
      req.agentPermissions = permissions;

      next();
    } catch (error) {
      logger.error('[checkRemoteAgentAccess] Error checking agent access:', error);
      res.status(500).json({
        error: {
          message: 'Internal server error while checking agent access',
          type: 'server_error',
          code: 'internal_error',
        },
      });
    }
  };
}

export function createCheckRemoteAgentAccess(deps: RemoteAgentAccessDependencies): RequestHandler {
  return createAgentAccessMiddleware(deps, (req) => req.body?.model || req.params?.model);
}

export function createCheckAgentTriggerAccess(deps: RemoteAgentAccessDependencies): RequestHandler {
  return createAgentAccessMiddleware(deps, (req) => req.body?.target?.agentId);
}
