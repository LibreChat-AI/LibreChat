import type { AppConfig } from '@librechat/data-schemas';
import type { ServerRequest, RequestBody, RequestUser } from '~/types/http';

/**
 * Who a helper works for. A request satisfies it, and so does the scope of a run that no
 * request started, so a helper that takes one cannot come to need Express.
 *
 * Only for a helper that reads these two itself. One that hands its caller on to injected code,
 * such as a storage strategy or a token issuer, takes `TurnSource`: that code may read more.
 */
export interface TurnCaller {
  user?: RequestUser;
  config?: AppConfig;
  /** How the user signed in. Code environment tokens record it. */
  authStrategy?: string;
}

/** What a chat turn's request carries that its run reads: nothing of HTTP. */
type TurnFields =
  | 'turnStartedAt'
  | 'historyBranch'
  | 'chatProjectFiles'
  | 'chatProjectContext'
  | 'resolvedConversation'
  | 'conversationCreatedAt'
  | 'chatProjectFilesPromise'
  | 'codeWorkspaceInheritance'
  | 'chatProjectContextEnabled'
  | 'chatProjectContextResourcesPromise';

/** A turn as a helper may meet it, before or after its user and config are known to be there. */
export interface TurnSource extends TurnCaller, Pick<ServerRequest, TurnFields> {
  body: RequestBody;
}

/**
 * The one object of a chat run. What the run keeps besides is stored under this object, such as
 * its MCP connections and memories, so it is never copied. For a web request it is the request.
 */
export interface TurnScope extends TurnSource {
  user: RequestUser;
  config: AppConfig;
}

function isTurnScope(source: TurnSource): source is TurnScope {
  return source.user != null && source.config != null;
}

/**
 * The scope of a web request's run: the request itself, never a copy, so what earlier code stored
 * under the request stays the run's. Throws when the request has no user or no config.
 */
export function requestScope(req: TurnSource): TurnScope {
  if (!isTurnScope(req)) {
    throw new Error('A chat run needs the signed-in user and the loaded config');
  }
  return req;
}

/**
 * A new scope for a run that no request started. Nothing may have been stored for the run before
 * this object exists. The body is copied, so the run never writes to the caller's.
 */
export function createTurnScope(facts: TurnScope): TurnScope {
  return { ...facts, body: { ...facts.body } };
}
