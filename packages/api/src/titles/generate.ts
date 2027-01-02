import type { AppConfig, ConversationMethods } from '@librechat/data-schemas';
import type { FiltersConfig } from 'librechat-data-provider';
import type { DiscordTriggerRequest } from '~/channels/discord/ask';
import type { TurnConversationRequest } from '~/conversations/save';
import type { AssistantConfig } from '~/protection/assistant';
import { isDiscordAsk, discordAskTitle } from '~/channels/discord/ask';
import { allowsAssistantSideEffects } from '~/protection/assistant';
import { getConversationWriteContext } from '~/conversations/save';
import { publishConversationTitle } from '~/conversations/title';
import { resolveConversationTitle } from '~/protection/title';
import { isTemporaryTurn } from '~/conversations/retention';
import { getOutboundTimeoutMs } from '~/utils/timeouts';
import { getSafeErrorMetadata } from '~/utils/errors';
import { isEnabled } from '~/utils/common';

/** The agent client's title call: from the user's text alone (`immediate`), or with the reply. */
export type TitleClient = {
  options?: { titleConvo?: boolean; agent?: { endpoint?: string | null } };
  truncationSink?: { intervention?: string; calls?: Record<string, string> };
  titleConvo: (input: {
    text: string;
    abortController: AbortController;
    immediate: boolean;
  }) => Promise<string | null | undefined>;
};

/** The request fields title generation reads: its config, retention and owner. */
export type TitleRequest = TurnConversationRequest &
  DiscordTriggerRequest & {
    config?: TurnConversationRequest['config'] &
      AssistantConfig & {
        endpoints?: AppConfig['endpoints'];
        filters?: FiltersConfig;
        timeouts?: { titleMs?: number };
      };
  };

export type TitleEnvironment = { TITLE_CONVO?: string };

/** Whether a provider guardrail or content filter refused or filtered the turn's reply. */
export function isTitleBlocked(client?: Pick<TitleClient, 'truncationSink'> | null): boolean {
  if (client?.truncationSink?.intervention) {
    return true;
  }
  const calls = client?.truncationSink?.calls;
  if (calls == null) {
    return false;
  }
  return Object.values(calls).some((ending) => ending === 'refused' || ending === 'filtered');
}

/** Without a resolved client, only request-wide policy can rule out a title. */
export function allowsAgentTitle(
  req: TitleRequest,
  env?: TitleEnvironment,
  enabled?: boolean,
): boolean {
  if (isTemporaryTurn(req)) {
    return false;
  }
  if (isDiscordAsk(req)) {
    return true;
  }
  if (req.config?.endpoints?.all?.titleConvo === false) {
    return false;
  }
  return isEnabled(env?.TITLE_CONVO ?? true) && allowsAssistantSideEffects(req.config, enabled);
}

export type TitleGeneration = {
  text: string;
  client?: TitleClient | null;
  immediate?: boolean;
  /** Cancels the title model call. */
  signal?: AbortSignal;
};

type Logger = {
  debug: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string, metadata: ReturnType<typeof getSafeErrorMetadata>) => void;
};

/**
 * Generates an Agent conversation's title without saving it, or returns `undefined` when titles
 * are off (`TITLE_CONVO`, the endpoint's `titleConvo`, output protection), the conversation is
 * temporary, or the model produced nothing. The title policy (filters) is already applied.
 */
export async function generateAgentTitle(
  deps: { logger: Logger; env?: TitleEnvironment },
  req: TitleRequest,
  { text, client, immediate = false, signal }: TitleGeneration,
): Promise<string | undefined> {
  if (isDiscordAsk(req) && !req.body?.isTemporary) {
    return (
      resolveConversationTitle({
        filters: req.config?.filters,
        candidate: discordAskTitle(text),
        fallback: 'Discord question',
      }) ?? undefined
    );
  }
  if (
    typeof client?.titleConvo !== 'function' ||
    isTitleBlocked(client) ||
    !allowsAgentTitle(req, deps.env, client.options?.titleConvo)
  ) {
    return undefined;
  }

  const abortController = new AbortController();
  const abort = () => abortController.abort();
  if (signal?.aborted) {
    abort();
  } else {
    signal?.addEventListener('abort', abort, { once: true });
  }
  try {
    const generated = await client.titleConvo({ text, abortController, immediate });
    if (!generated) {
      deps.logger.debug('[generateTitle] No title generated');
      return undefined;
    }
    return (
      resolveConversationTitle({ filters: req.config?.filters, candidate: generated }) ?? undefined
    );
  } catch (error) {
    deps.logger.error('[generateTitle] Title call failed', getSafeErrorMetadata(error));
    return undefined;
  } finally {
    signal?.removeEventListener('abort', abort);
    abort();
  }
}

/**
 * Generates and saves a title in one step, for a resumed approval turn that waits for it and
 * reports it on its own stream. The model call runs under the configured `titleMs` deadline.
 */
export async function publishAgentTitle(
  deps: Pick<ConversationMethods, 'saveConvo' | 'getConvo'> & {
    titleCache: Parameters<typeof publishConversationTitle>[0]['titleCache'];
    logger: Logger;
    env?: TitleEnvironment;
  },
  req: TitleRequest,
  {
    conversationId,
    onTitleGenerated,
    ...generation
  }: Omit<TitleGeneration, 'signal' | 'immediate'> & {
    conversationId?: string;
    onTitleGenerated?: (event: { conversationId: string; title: string }) => Promise<void> | void;
  },
): Promise<void> {
  if (!conversationId) {
    deps.logger.warn('[addTitle] Missing conversationId; skipping title generation');
    return;
  }
  try {
    const title = await generateAgentTitle(deps, req, {
      ...generation,
      signal: AbortSignal.timeout(getOutboundTimeoutMs(req.config, 'titleMs')),
    });
    if (title == null) {
      return;
    }
    await publishConversationTitle(deps, {
      ctx: getConversationWriteContext(req),
      conversationId,
      title,
      onTitleGenerated,
    });
  } catch (error) {
    deps.logger.error('[addTitle] Title publication failed', getSafeErrorMetadata(error));
  }
}
