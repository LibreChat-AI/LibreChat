import { useCallback } from 'react';
import { useSetAtom } from 'jotai';
import { Constants, EModelEndpoint, isRetiredEndpoint } from 'librechat-data-provider';
import type { TConversation, TPreset, Agent } from 'librechat-data-provider';
import { guardPlaygroundNavigation } from '~/components/Chat/Playground/state';
import useGetConversation from '~/hooks/Conversations/useGetConversation';
import useDefaultConvo from '~/hooks/Conversations/useDefaultConvo';
import { useAgentsMapContext } from '~/Providers/AgentsMapContext';
import { activateCatalog } from '~/hooks/useCatalogWarmup';
import { logger, specDisplayFieldReset } from '~/utils';
import useNewConvo from '~/hooks/useNewConvo';

export default function useSelectAgent() {
  const guard = useSetAtom(guardPlaygroundNavigation);
  const agentsMap = useAgentsMapContext();
  const getDefaultConversation = useDefaultConvo();
  const { newConversation } = useNewConvo();
  const getConversation = useGetConversation(0);

  const updateConversation = useCallback(
    async (agent: Partial<Agent>, template: Partial<TPreset | TConversation>) => {
      const conversation = await getConversation();
      logger.log('conversation', 'Updating conversation with agent', agent);
      if (
        isRetiredEndpoint(conversation?.endpoint) ||
        isRetiredEndpoint(conversation?.endpointType)
      ) {
        newConversation({
          template: { ...(template as Partial<TConversation>) },
          preset: template as Partial<TPreset>,
          retarget: true,
        });
        return;
      }
      const switchesAgent = conversation?.agent_id !== agent.id;
      const resolvedConvo = getDefaultConversation({
        conversation: {
          ...(conversation ?? {}),
          agent_id: agent.id,
          codeEnvironmentMode: switchesAgent ? undefined : conversation?.codeEnvironmentMode,
          codeWorkspaces: switchesAgent ? undefined : conversation?.codeWorkspaces,
          ...specDisplayFieldReset,
        },
        preset: template,
      });
      const currentConvo = {
        ...resolvedConvo,
        codeEnvironmentMode: switchesAgent ? undefined : conversation?.codeEnvironmentMode,
        codeWorkspaces: switchesAgent ? undefined : conversation?.codeWorkspaces,
      };
      newConversation({
        template: currentConvo,
        preset: template as Partial<TPreset>,
        retarget: true,
      });
    },
    [getConversation, getDefaultConversation, newConversation],
  );

  /**
   * The agents map is a deferred catalog, so `undefined` means it has not loaded, not that the
   * agent is gone. The caller already holds the agent it offers; only a loaded map may refuse it.
   */
  const onSelect = useCallback(
    async (value: string) => {
      if (agentsMap != null && agentsMap[value] == null) {
        return;
      }

      const template: Partial<TPreset | TConversation> = {
        endpoint: EModelEndpoint.agents,
        agent_id: value,
        conversationId: Constants.NEW_CONVO as string,
        codeEnvironmentMode: undefined,
        codeWorkspaces: undefined,
        ...specDisplayFieldReset,
      };

      const select = () => {
        activateCatalog('agents');
        return updateConversation({ id: value }, template);
      };
      if (!guard(null, select)) await select();
    },
    [agentsMap, guard, updateConversation],
  );

  return { onSelect };
}
