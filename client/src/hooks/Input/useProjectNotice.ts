import { callerMay, isAgentsEndpoint } from 'librechat-data-provider';
import type { TConversation } from 'librechat-data-provider';
import { useGetAgentByIdQuery, useProjectQuery } from '~/data-provider';
import { useLocalize } from '~/hooks';

type Conversation = Pick<
  TConversation,
  'agent_id' | 'endpoint' | 'endpointType' | 'chatProjectId'
> | null;

/** The name of the agent of this conversation, if its owner lets nobody add instructions. */
function useClosedAgent(conversation?: Conversation): string | undefined {
  const isAgent = isAgentsEndpoint(conversation?.endpointType ?? conversation?.endpoint);
  const { data: agent } = useGetAgentByIdQuery(isAgent ? conversation?.agent_id : undefined);
  return isAgent && agent != null && !callerMay(agent, 'instructions')
    ? (agent.name ?? agent.id)
    : undefined;
}

/**
 * What to tell the person when the chat is in a project whose instructions an agent of the chat
 * does not use: one line per such agent, and none while anything about it is unknown.
 */
export default function useProjectNotice(
  conversation: Conversation,
  addedConversation?: Conversation,
): string[] {
  const localize = useLocalize();
  const { data: project } = useProjectQuery(conversation?.chatProjectId);
  const names = [useClosedAgent(conversation), useClosedAgent(addedConversation)];
  if (!project?.instructions?.trim()) {
    return [];
  }
  return [...new Set(names)].flatMap((name) =>
    name == null ? [] : [localize('com_ui_project_instructions_unused', { agent: name })],
  );
}
