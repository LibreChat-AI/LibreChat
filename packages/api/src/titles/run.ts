import { logger } from '@librechat/data-schemas';
import { Providers, TitleMethod } from '@librechat/agents';
import { Constants, EModelEndpoint } from 'librechat-data-provider';
import type { ClientOptions, IState, Run } from '@librechat/agents';
import type { AppConfig } from '@librechat/data-schemas';
import type { ProviderConfigResult, TitleConfig } from '~/endpoints/config/providers';
import type { EndpointDbMethods } from '~/types/endpoints';
import type { CollectedCharge } from '~/agents/chat/usage';
import type { ServerRequest } from '~/types/http';
import type { RequestBody } from '~/types';
import { getProviderConfig, resolveTitleConfig } from '~/endpoints/config/providers';
import { getSideCallParameters, keepSideCallOptions } from '~/agents/sideCall';
import { requirePrivateTextAdmission } from '~/protection/private/submission';
import { getBalanceConfig, getTransactionsConfig } from '~/app/config';
import { getAgentRegion } from '~/endpoints/bedrock/initialize';
import { createSafeAgent, createSafeUser } from '~/utils/env';
import { resolveRequestTenantId } from '~/middleware/tenant';
import { removeDeniedProviderTools } from '~/agents/search';
import { prepareTitleClientOptions } from '~/agents/client';
import { resolveConfigHeaders } from '~/utils/headers';
import { createUsageCollector } from '~/agents/usage';
import { getSafeErrorMetadata } from '~/utils/errors';
import { sanitizeTitle } from '~/utils/sanitizeTitle';

const LOG_PREFIX = '[generateRunTitle]';

type TitleOptions = Parameters<Run<IState>['generateTitle']>[0];

/** The agent whose endpoint and model a title falls back to. */
export type TitleAgent = {
  id?: string;
  provider: string;
  endpoint?: string | null;
  model?: string | null;
  model_parameters?: { model?: string; region?: string } | null;
};

export type RunTitleInput = {
  req: ServerRequest;
  agent: TitleAgent;
  run: Pick<Run<IState>, 'generateTitle'>;
  /** What the user wrote. */
  text: string;
  /** The reply; empty for a title from the user's text alone. */
  contentParts: TitleOptions['contentParts'];
  signal: AbortSignal;
  userId?: string;
  ids: Pick<RequestBody, 'conversationId' | 'messageId' | 'parentMessageId'>;
};

export type RunTitleDependencies = {
  db: EndpointDbMethods;
  recordUsage: (charge: CollectedCharge) => Promise<void>;
};

/** Which provider and settings title a conversation of `endpoint`. Throws for an unknown one. */
export function resolveTitleSource(
  endpoint: string,
  appConfig?: AppConfig,
): { provider: ProviderConfigResult; config: TitleConfig } {
  const provider = getProviderConfig({ provider: endpoint, appConfig });
  const { customEndpointConfig } = provider;
  return { provider, config: resolveTitleConfig({ appConfig, endpoint, customEndpointConfig }) };
}

/**
 * Asks the title model of an agent's endpoint for a conversation title and charges its tokens.
 * Resolves to `undefined` when titles are off for the endpoint or the model call fails.
 */
export async function generateRunTitle(
  { db, recordUsage }: RunTitleDependencies,
  { req, agent, run, text, contentParts, signal, userId, ids }: RunTitleInput,
): Promise<string | undefined> {
  const appConfig = req.config;
  let endpoint = agent.endpoint ?? '';
  const resolved = resolveTitleSource(endpoint, appConfig);
  const { config } = resolved;
  let source = resolved.provider;

  if (config.titleConvo === false) {
    logger.debug(`${LOG_PREFIX} Title generation disabled for endpoint "${endpoint}"`);
    return;
  }

  if (config.titleEndpoint && config.titleEndpoint !== endpoint) {
    try {
      source = getProviderConfig({ provider: config.titleEndpoint, appConfig });
      endpoint = config.titleEndpoint;
    } catch (error) {
      logger.warn(
        `${LOG_PREFIX} Error getting title endpoint config for "${config.titleEndpoint}", falling back to default`,
        getSafeErrorMetadata(error),
      );
    }
  }

  const configured = config.titleModel !== Constants.CURRENT_MODEL ? config.titleModel : undefined;
  const model = configured || agent.model || agent.model_parameters?.model;
  const sideCall = { model, source, parameters: config.titleModelParameters };
  const options = await source.getOptions({
    req,
    endpoint,
    model_parameters: {
      ...getSideCallParameters(sideCall),
      model,
      ...getAgentRegion(agent, endpoint),
    },
    db,
  });

  removeDeniedProviderTools(appConfig?.endpoints?.[EModelEndpoint.agents]?.toolApproval, options);

  let provider = options.provider ?? source.overrideProvider ?? agent.provider;
  if (endpoint === EModelEndpoint.azureOpenAI) {
    const azure = options.llmConfig as { azureOpenAIApiInstanceName?: string } | undefined;
    provider = azure?.azureOpenAIApiInstanceName == null ? Providers.OPENAI : Providers.AZURE;
  }

  const titleMethod = config.titleMethod as TitleMethod | undefined;
  const clientOptions = prepareTitleClientOptions({
    llmConfig: options.llmConfig as Record<string, unknown>,
    configOptions: options.configOptions as Record<string, unknown> | undefined,
    titleMethod,
    kept: keepSideCallOptions({ ...sideCall, provider, llmConfig: options.llmConfig }),
  });
  if (
    provider === Providers.GOOGLE &&
    (titleMethod === TitleMethod.FUNCTIONS || titleMethod === TitleMethod.STRUCTURED)
  ) {
    clientOptions.json = true;
  }

  /** Resolves request placeholders in every provider's header location: OpenAI's
   *  `configuration.defaultHeaders`, Anthropic's `clientOptions.defaultHeaders` and Google's
   *  `customHeaders`. */
  resolveConfigHeaders({
    llmConfig: clientOptions,
    user: createSafeUser(req.user),
    tenantId: resolveRequestTenantId(req),
    body: ids,
    agent: createSafeAgent(agent),
  });

  const { handleLLMEnd, collected } = createUsageCollector(provider);
  try {
    await requirePrivateTextAdmission(req, signal);
    const { title } = await run.generateTitle({
      provider: provider as TitleOptions['provider'],
      clientOptions: clientOptions as ClientOptions,
      inputText: text,
      contentParts,
      titleMethod,
      titlePrompt: config.titlePrompt,
      titlePromptTemplate: config.titlePromptTemplate,
      chainOptions: {
        runName: 'TitleRun',
        signal,
        callbacks: [{ handleLLMEnd }],
        configurable: { thread_id: ids.conversationId, user_id: userId ?? req.user?.id },
      },
    });

    await recordUsage({
      collectedUsage: collected,
      context: 'title',
      model: clientOptions.model as string | undefined,
      balance: getBalanceConfig(appConfig),
      transactions: getTransactionsConfig(appConfig),
      endpointTokenConfig: options.endpointTokenConfig,
      crossEndpoint: true,
    }).catch((error) => {
      logger.error(`${LOG_PREFIX} Error recording usage`, getSafeErrorMetadata(error));
    });
    return sanitizeTitle(title ?? '');
  } catch (error) {
    logger.error(`${LOG_PREFIX} Error`, getSafeErrorMetadata(error));
    return;
  }
}
