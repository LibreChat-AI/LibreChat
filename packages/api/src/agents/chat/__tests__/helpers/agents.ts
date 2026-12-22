import { FileSources, EImageOutputType } from 'librechat-data-provider';
import type { Agent, AgentSubagentsConfig } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { InitializedAgent } from '~/agents/initialize';
import type { RequestUser } from '~/types/http';
import { resolveTurnDeliveryRouting } from '~/agents/files/delivery';

export const user: RequestUser = {
  _id: 'user-1',
  id: 'user-1',
  email: 'user@example.test',
  emailVerified: true,
  provider: 'local',
};
export const config: AppConfig = {
  config: {},
  fileStrategy: FileSources.local,
  imageOutputType: EImageOutputType.PNG,
};

export function makeAgent(id: string, subagents?: AgentSubagentsConfig): Agent {
  return {
    _id: `${id}-doc`,
    id,
    name: id,
    description: null,
    created_at: 0,
    avatar: null,
    provider: 'openAI',
    model: 'gpt-test',
    model_parameters: {
      temperature: 1,
      maxContextTokens: 4096,
      max_context_tokens: 4096,
      max_output_tokens: 1024,
      top_p: 1,
      frequency_penalty: 0,
      presence_penalty: 0,
    },
    subagents,
  };
}

export function makeConfig(agent: Agent): InitializedAgent {
  return {
    ...agent,
    tools: [],
    attachments: [],
    requestAttachments: [],
    currentRequestAttachments: [],
    agentContextAttachments: [],
    toolContextMap: {},
    maxContextTokens: 1000,
    useLegacyContent: false,
    resendFiles: false,
    deliveryRouting: resolveTurnDeliveryRouting({ agent: { provider: 'openAI' } }),
    codeEnvAvailable: false,
    statefulCodeSessions: false,
    statefulCodeEnvironment: undefined,
    codeSessionKey: 'execute_code',
    codeExecutionContext: {
      baseUrl: 'https://code.example.test/v1',
      codeSessionKey: 'execute_code',
      executionProfile: 'default',
      statefulSessions: false,
    },
    skillAuthoringAvailable: false,
  };
}
