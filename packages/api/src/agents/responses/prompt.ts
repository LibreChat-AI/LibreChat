import { EModelEndpoint } from 'librechat-data-provider';
import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type { TAgentsEndpoint } from 'librechat-data-provider';
import type { PrepareResponseRunPromptParams, PreparedResponseRunPrompt } from '../remote/prompt';
import type { TextKey } from '~/protection/private/crypto';
import type { InternalMessage } from './service';
import type { InputItem } from './types';
import { hasModelBoundContentProtection } from '~/middleware/modelBoundContent';
import { createResponseReasoning, ResponseReasoningError } from './reasoning';

type Agent = PrepareResponseRunPromptParams['primaryConfig'] & { summarization?: unknown };

/** Apply provider-private replay after canonical formatting and content protection. */
export function prepareResponseReasoningPrompt<T extends PreparedResponseRunPrompt>(
  prompt: T,
  input: {
    principal: { userId: string; tenantId?: string | null };
    primaryConfig: Agent;
    runAgents: readonly Agent[];
    key?: TextKey;
    request: {
      input: string | InputItem[];
      include?: readonly string[];
      store?: boolean;
      background?: boolean;
      previous_response_id?: string;
    };
    previousMessages: InternalMessage[];
    appConfig?: PrepareResponseRunPromptParams['appConfig'] & {
      endpoints?: { [EModelEndpoint.agents]?: Pick<TAgentsEndpoint, 'remoteApi'> };
    };
    summarizationConfig?: unknown;
  },
): Omit<T, 'formattedMessages' | 'indexTokenCountMap'> & {
  formattedMessages: BaseMessage[];
  indexTokenCountMap: T['indexTokenCountMap'] | undefined;
  reasonState: ReturnType<typeof createResponseReasoning>;
} {
  const { principal, primaryConfig, request, appConfig } = input;
  const reasonState = createResponseReasoning(
    principal,
    primaryConfig,
    input.runAgents,
    input.key,
    {
      includeEncrypted: request.include?.includes('reasoning.encrypted_content') === true,
      store: request.store === true || request.background === true,
      summarization: primaryConfig.summarization ?? input.summarizationConfig,
      limits: appConfig?.endpoints?.[EModelEndpoint.agents]?.remoteApi?.reasoning,
      protectedInput: hasModelBoundContentProtection(
        appConfig?.filters,
        appConfig?.messageFilter?.pii,
      ),
    },
  );
  const formattedMessages = reasonState.prepareProviderPrompt(
    prompt.formattedMessages,
    input.previousMessages,
    request.input,
    request.previous_response_id,
    !prompt.initialSummary &&
      !primaryConfig.manualSkillPrimes?.length &&
      !primaryConfig.alwaysApplySkillPrimes?.length,
  );
  return {
    ...prompt,
    formattedMessages,
    indexTokenCountMap:
      formattedMessages === prompt.formattedMessages ? prompt.indexTokenCountMap : undefined,
    reasonState,
  };
}

/** Route expected replay denials through the active transport's pre-output failure callback. */
export function handleResponseReasoningFailure<T>(
  error: unknown,
  reject: (status: number, message: string, type: 'invalid_request', code: string) => T,
  fallback: () => T,
): T {
  if (error instanceof ResponseReasoningError)
    return reject(error.status, error.message, 'invalid_request', error.code);
  return fallback();
}
