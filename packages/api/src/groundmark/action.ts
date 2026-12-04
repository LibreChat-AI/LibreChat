import { logger } from '@librechat/data-schemas';
import { AuthTypeEnum } from 'librechat-data-provider';
import type { ActionRequestSigner } from 'librechat-data-provider';
import type {
  GroundmarkUser,
  GroundmarkResolver,
  GroundmarkResolveCode,
  GroundmarkResolverDeps,
} from './resolver';
import { createGroundmarkResolver } from './resolver';
import { isAbortError } from '../utils/errors';

/**
 * Connects Groundmark identities to Action execution: for an Action whose auth type is
 * `groundmark`, returns the signer `RequestExecutor.execute` calls with the finished request.
 */

/** Why signing was refused: a resolver decision, or `lookup_failed` when checking the user threw
 * (a database error, say), whose details stay in the server log. */
export type GroundmarkRefusalCode = GroundmarkResolveCode | 'lookup_failed';

/** Thrown when a request may not be signed. The message is a stable code, safe to show the
 * model; the reason, which names users and agents, goes to the server log only. */
export class GroundmarkRefusedError extends Error {
  readonly code: GroundmarkRefusalCode;

  constructor(code: GroundmarkRefusalCode) {
    super(`Groundmark signing refused (${code})`);
    this.name = 'GroundmarkRefusedError';
    this.code = code;
  }
}

/** One resolver per loaded `groundmark` section, so each identity's key is loaded once and a
 * config reload (a new section object) starts fresh. */
const resolvers = new WeakMap<object, GroundmarkResolver>();

function resolverFor(
  config: unknown,
  getUserPrincipals: GroundmarkResolverDeps['getUserPrincipals'],
): GroundmarkResolver | undefined {
  if (config == null || typeof config !== 'object') {
    return undefined;
  }
  let resolver = resolvers.get(config);
  if (!resolver) {
    resolver = createGroundmarkResolver({ config, getUserPrincipals });
    resolvers.set(config, resolver);
  }
  return resolver;
}

export type GroundmarkActionSignerParams = {
  /** The stored Action; only `metadata.auth.type` is read. */
  action: { metadata?: { auth?: { type?: string } | null } | null };
  /** The OpenAPI `operationId` the tool calls. */
  operation?: string;
  /** The agent running the tool; absent for Assistants, which have no Groundmark identities. */
  agentId?: string | null;
  /** The LibreChat user the run belongs to. */
  user?: (GroundmarkUser & Record<string, unknown>) | null;
  /** `appConfig.groundmark`. */
  config: unknown;
  getUserPrincipals: GroundmarkResolverDeps['getUserPrincipals'];
};

/** The signer for a Groundmark Action, or `undefined` for any other auth type. */
export function createGroundmarkActionSigner(
  params: GroundmarkActionSignerParams,
): ActionRequestSigner | undefined {
  if (params.action.metadata?.auth?.type !== AuthTypeEnum.Groundmark) {
    return undefined;
  }
  const resolver = resolverFor(params.config, params.getUserPrincipals);
  const user: GroundmarkUser | null = params.user?.id
    ? {
        id: String(params.user.id),
        idOnTheSource: params.user.idOnTheSource,
      }
    : null;

  return async (request) => {
    if (!resolver || !params.agentId) {
      logger.warn(
        `[Groundmark] no_identity: ${params.agentId ? `agent ${params.agentId}` : 'a run without an agent'} has no Groundmark identity`,
      );
      throw new GroundmarkRefusedError('no_identity');
    }
    let result: Awaited<ReturnType<GroundmarkResolver['resolve']>>;
    try {
      result = await resolver.resolve({
        agentId: params.agentId,
        user,
        method: request.method,
        url: request.url,
        operation: params.operation,
      });
    } catch (error) {
      /** The tool result reaches the model, so a raw database or loader error must not. */
      if (isAbortError(error)) {
        throw error;
      }
      logger.error('[Groundmark] lookup_failed: checking the run before signing threw', error);
      throw new GroundmarkRefusedError('lookup_failed');
    }
    if (!result.ok) {
      logger.warn(`[Groundmark] ${result.error.code}: ${result.error.message}`);
      throw new GroundmarkRefusedError(result.error.code);
    }
    return result.value.signer.sign({
      method: request.method,
      url: request.url,
      headers: request.headers,
      body: request.body,
      coverHeaders: request.coverHeaders,
      nonce: request.nonce,
    });
  };
}
