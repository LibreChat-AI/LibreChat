import { A2A_PROTOCOL_VERSION } from '@a2a-js/sdk';
import type { A2AServingConfig, Agent } from 'librechat-data-provider';
import type { AgentCard } from '@a2a-js/sdk';

export type ServedAgent = Pick<Agent, 'id' | 'name' | 'description' | 'conversation_starters'> & {
  /** Only counted: the version number is all that a caller learns of them. */
  versions?: readonly unknown[];
};

export const A2A_PATH = '/api/agents/a2a/v1';

/**
 * The card of an agent, for a caller that may use it. It is written field by field: instructions,
 * model, tools, files and owner of the agent have no place on it.
 */
export function buildServedCard(
  agent: ServedAgent,
  { origin, provider }: { origin: string; provider?: A2AServingConfig['provider'] },
): AgentCard {
  const name = agent.name || 'Agent';
  const description = agent.description || '';
  return {
    name,
    description,
    version: String(agent.versions?.length || 1),
    supportedInterfaces: [
      {
        url: `${origin}${A2A_PATH}/${encodeURIComponent(agent.id)}`,
        protocolBinding: 'JSONRPC',
        protocolVersion: A2A_PROTOCOL_VERSION,
        tenant: '',
      },
    ],
    provider: provider && { organization: provider.organization, url: provider.url },
    capabilities: { streaming: true, pushNotifications: false, extensions: [] },
    securitySchemes: {
      apiKey: {
        scheme: {
          $case: 'httpAuthSecurityScheme',
          value: { description: 'An agent API key.', scheme: 'Bearer', bearerFormat: '' },
        },
      },
    },
    securityRequirements: [{ schemes: { apiKey: { list: [] } } }],
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: [
      {
        id: 'chat',
        name,
        description,
        tags: ['chat'],
        examples: [...(agent.conversation_starters ?? [])],
        inputModes: [],
        outputModes: [],
        securityRequirements: [],
      },
    ],
    signatures: [],
  };
}
