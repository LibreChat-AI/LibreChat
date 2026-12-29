import { logger } from '@librechat/data-schemas';
import { ContentTypes } from 'librechat-data-provider';
import type { IState, Run } from '@librechat/agents';
import type { TitleClient, TitleEnvironment, TitleRequest } from '~/titles/generate';
import type { EndpointDbMethods } from '~/types/endpoints';
import type { InitializedAgent } from '../initialize';
import type { ChargeMethods } from '../chat/usage';
import type { ServerRequest } from '~/types/http';
import type { InternalMessage } from './service';
import type { TitleTasks } from '~/titles/task';
import type { Response } from './types';
import { allowsAgentTitle, generateAgentTitle } from '~/titles/generate';
import { generateRunTitle, resolveTitleSource } from '~/titles/run';
import { getConversationWriteContext } from '~/conversations/save';
import { isTemporaryTurn } from '~/conversations/retention';
import { getOutboundTimeoutMs } from '~/utils/timeouts';
import { getSafeErrorMetadata } from '~/utils/errors';
import { recordCollectedUsage } from '../usage';
import { responseOutputText } from './segments';
import { resolveA2ATitle } from '../a2a/chat';
import { usageDeps } from '../chat/usage';

/** The app's title machinery, shared with web chat. */
export interface ResponseTitleHost {
  tasks: Pick<TitleTasks, 'admit'>;
  env?: TitleEnvironment;
}

/** Reads the caller's own provider keys and charges the title's tokens. */
export type ResponseTitleDb = EndpointDbMethods & ChargeMethods;

export interface ResponseTitleParams {
  agent: InitializedAgent;
  conversationId: string;
  responseId: string;
  parentMessageId: string;
  messages: InternalMessage[];
  /** What the conversation is called when no title can be generated. */
  fallback: string | null;
}

/** The generated title of the conversation that a Responses turn starts. */
export interface ResponseTitle {
  /** Generates and saves it in the background, once, from the stored turn. Never throws. */
  start(run: Pick<Run<IState>, 'generateTitle'>, response: Response): void;
  /** Saves the fallback, for a turn that ends without an answer to title. Never throws. */
  skip(): void;
}

/** What the user first wrote. */
function firstUserText(messages: InternalMessage[]): string {
  for (const { role, content } of messages) {
    if (role !== 'user') continue;
    const parts = typeof content === 'string' ? [content] : content.map((part) => textOf(part));
    const text = parts.filter(Boolean).join('\n').trim();
    if (text) return text;
  }
  return '';
}

const textOf = (part: object): string =>
  'text' in part && typeof part.text === 'string' ? part.text : '';

/**
 * Plans the title of a new conversation with web chat's switches, model, billing and delivery.
 * Returns `undefined` when titles are off or there is no text to title, so the conversation gets
 * its final name at once.
 */
export function prepareResponseTitle(
  {
    agent,
    fallback,
    messages,
    responseId,
    conversationId,
    parentMessageId,
    req,
  }: ResponseTitleParams & { req: ServerRequest },
  { tasks, env, db }: ResponseTitleHost & { db: ResponseTitleDb },
): ResponseTitle | undefined {
  const userId = req.user?.id;
  const text = firstUserText(messages);
  const request = req as TitleRequest;
  if (!userId || !text || isTemporaryTurn(req)) return;
  try {
    const { config } = resolveTitleSource(agent.endpoint ?? '', req.config);
    if (!allowsAgentTitle(request, env, config.titleConvo)) return;
  } catch (error) {
    logger.warn('[Responses API] No title model for the agent', getSafeErrorMetadata(error));
    return;
  }

  const createClient = (
    run: Pick<Run<IState>, 'generateTitle'>,
    response: Response,
  ): TitleClient => ({
    titleConvo: async ({ abortController }) => {
      const remote = resolveA2ATitle({ agent, req }, text);
      if (remote) return remote.title;
      return generateRunTitle(
        {
          db,
          recordUsage: async ({ crossEndpoint: _, ...charge }) => {
            await recordCollectedUsage(usageDeps(db), {
              ...charge,
              user: userId,
              conversationId,
              messageId: responseId,
            });
          },
        },
        {
          req,
          run,
          text,
          agent,
          userId,
          signal: abortController.signal,
          contentParts: [{ type: ContentTypes.TEXT, text: responseOutputText(response) }],
          ids: { conversationId, parentMessageId, messageId: responseId },
        },
      );
    },
  });

  let started = false;
  const save = (generate: (signal: AbortSignal) => Promise<string | null | undefined>) => {
    if (started) return;
    started = true;
    void tasks
      .admit({
        userId,
        conversationId,
        tenantId: req.user?.tenantId || undefined,
        ctx: getConversationWriteContext(req),
      })
      .then((attempt) =>
        attempt.run({ generate, timeoutMs: getOutboundTimeoutMs(req.config, 'titleMs') }),
      )
      .catch((error) => {
        logger.error('[Responses API] Error starting title', getSafeErrorMetadata(error));
      });
  };
  return {
    start: (run, response) =>
      save(
        async (signal) =>
          (await generateAgentTitle({ logger, env }, request, {
            text,
            signal,
            client: createClient(run, response),
          })) ?? fallback,
      ),
    skip: () => save(async () => fallback),
  };
}
