import { useMemo, useCallback } from 'react';
import { EModelEndpoint } from 'librechat-data-provider';
import { ChatStarters } from '@librechat/chat/components';
import { useGetEndpointsQuery, useGetStartupConfig } from '~/data-provider';
import { getIconEndpoint, getEntity, getModelSpec } from '~/utils';
import { useChatContext, useAgentsMapContext } from '~/Providers';
import useStageText from '~/hooks/Input/useStageText';
import { useSubmitMessage } from '~/hooks';

const ConversationStarters = () => {
  const { index, conversation, isSubmitting } = useChatContext();
  const agentsMap = useAgentsMapContext();
  const { data: endpointsConfig } = useGetEndpointsQuery();
  const { data: startupConfig } = useGetStartupConfig();

  const endpointType = useMemo(() => {
    let ep = conversation?.endpoint ?? '';
    if (ep === EModelEndpoint.azureOpenAI) {
      ep = EModelEndpoint.openAI;
    }
    return getIconEndpoint({
      endpointsConfig,
      iconURL: conversation?.iconURL,
      endpoint: ep,
    });
  }, [conversation?.endpoint, conversation?.iconURL, endpointsConfig]);

  const { entity } = getEntity({
    endpoint: endpointType,
    agentsMap,
    agent_id: conversation?.agent_id,
  });

  const modelSpec = useMemo(
    () => getModelSpec({ specName: conversation?.spec, startupConfig }),
    [conversation?.spec, startupConfig],
  );

  const conversation_starters = useMemo(() => {
    if (entity?.conversation_starters?.length) {
      return entity.conversation_starters;
    }

    if (modelSpec?.conversation_starters?.length) {
      return modelSpec.conversation_starters;
    }

    return [];
  }, [entity, modelSpec]);

  const { submitMessage } = useSubmitMessage();
  const stageText = useStageText(index);
  /** A starter that cannot be sent yet, for instance while the code workspace loads, waits in the
   *  composer; a second click on one that is already on its way does nothing. */
  const sendConversationStarter = useCallback(
    (text: string) => {
      if (submitMessage({ text }) === false && !isSubmitting) {
        stageText(text);
      }
    },
    [submitMessage, stageText, isSubmitting],
  );

  return <ChatStarters starters={conversation_starters} onSelect={sendConversationStarter} />;
};

export default ConversationStarters;
