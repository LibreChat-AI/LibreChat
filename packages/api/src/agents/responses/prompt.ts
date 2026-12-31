import { Constants, EModelEndpoint } from 'librechat-data-provider';
import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type { TAgentsEndpoint } from 'librechat-data-provider';
import type { PrepareResponseRunPromptParams, PreparedResponseRunPrompt } from '../remote/prompt';
import type { UnlockedText } from '~/protection/private/owner';
import type { InternalMessage } from './service';
import type { InputItem } from './types';
import { hasModelBoundContentProtection } from '~/middleware/modelBoundContent';
import { createResponseReasoning, ResponseReasoningError } from './reasoning';
import { listContextParts } from '../systemParts';

type Agent = PrepareResponseRunPromptParams['primaryConfig'] & {
  summarization?: unknown;
  toolDefinitions?: readonly { name: string }[];
};

/** The SDK adds the system message after the history has been formatted. */
function hasInstructions(agent: Agent): boolean {
  return Boolean(
    agent.instructions?.trim() ||
      agent.additional_instructions?.trim() ||
      listContextParts(agent).some(({ text }) => text.trim()) ||
      // These runners add their own instructions in AgentContext.
      agent.toolDefinitions?.some(
        ({ name }) =>
          name === Constants.PROGRAMMATIC_TOOL_CALLING ||
          name === Constants.BASH_PROGRAMMATIC_TOOL_CALLING,
      ),
  );
}

/** Apply provider-private replay after canonical formatting and content protection. */
export function prepareResponseReasoningPrompt<T extends PreparedResponseRunPrompt>(
  prompt: T,
  input: {
    principal: { userId: string; tenantId?: string | null };
    primaryConfig: Agent;
    runAgents: readonly Agent[];
    /** Nothing where this process has no key: then no reasoning is kept or used. */
    text?: UnlockedText;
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
    checkpointInstructions?: (present: boolean) => boolean | 'legacy';
  },
): Omit<T, 'formattedMessages' | 'indexTokenCountMap'> & {
  formattedMessages: BaseMessage[];
  indexTokenCountMap: T['indexTokenCountMap'] | undefined;
  reasonState: ReturnType<typeof createResponseReasoning>;
} {
  const { principal, primaryConfig, request, appConfig } = input;
  const primed = Boolean(
    prompt.initialSummary ||
      primaryConfig.manualSkillPrimes?.length ||
      primaryConfig.alwaysApplySkillPrimes?.length,
  );
  const instructions = primed || hasInstructions(primaryConfig);
  const startedWithInstructions = input.checkpointInstructions?.(instructions) ?? instructions;
  const reasonState = createResponseReasoning(
    principal,
    primaryConfig,
    input.runAgents,
    input.text,
    {
      instructions: instructions || startedWithInstructions !== false,
      legacyCheckpoint: startedWithInstructions === 'legacy',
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
    startedWithInstructions === 'legacy' ? !primed : !startedWithInstructions,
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
