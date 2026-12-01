import { useMemo } from 'react';
import { isAgentsEndpoint } from 'librechat-data-provider';
import type { TConversation } from 'librechat-data-provider';
import type { SetterOrUpdater } from 'recoil';
import { useGetEndpointsQuery } from '~/data-provider';
import { EndpointIcon } from '~/components/Endpoints';
import { useAgentsMapContext } from '~/Providers';
import { useLocalize } from '~/hooks';
import HeaderChip from './HeaderChip';

export default function AddedConvo({
  addedConvo,
  setAddedConvo,
}: {
  addedConvo: TConversation | null;
  setAddedConvo: SetterOrUpdater<TConversation | null>;
}) {
  const agentsMap = useAgentsMapContext();
  const { data: endpointsConfig } = useGetEndpointsQuery();
  const localize = useLocalize();
  const title = useMemo(() => {
    // Priority: agent name > modelDisplayLabel > modelLabel > model
    if (isAgentsEndpoint(addedConvo?.endpoint)) {
      const agent = addedConvo?.agent_id ? agentsMap?.[addedConvo.agent_id] : undefined;
      /** Never fall into the model-label chain for agents — it would reveal the
       *  underlying model an agent author may intend to keep private. */
      return `+ ${agent?.name || localize('com_ui_agent')}`;
    }

    const endpointConfig = endpointsConfig?.[addedConvo?.endpoint ?? ''];
    const displayLabel =
      endpointConfig?.modelDisplayLabel || addedConvo?.modelLabel || addedConvo?.model || 'AI';

    return `+ ${displayLabel}`;
  }, [addedConvo, agentsMap, endpointsConfig, localize]);

  if (!addedConvo) {
    return null;
  }
  return (
    <HeaderChip
      icon={
        <div className="icon-md">
          {' '}
          <EndpointIcon
            conversation={addedConvo}
            endpointsConfig={endpointsConfig}
            agentsMap={agentsMap}
            containerClassName="avatar-stroke overflow-hidden rounded-full"
            context="menu-item"
            size={20}
          />
        </div>
      }
      label={title}
      closeLabel={localize('com_ui_close_added_conversation')}
      onClose={() => setAddedConvo(null)}
    />
  );
}
