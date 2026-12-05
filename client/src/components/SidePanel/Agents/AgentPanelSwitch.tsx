import { useEffect } from 'react';
import { useAtomValue } from 'jotai';
import { useRecoilValue } from 'recoil';
import { AgentPanelProvider, useAgentPanelContext } from '~/Providers/AgentPanelContext';
import { Panel, isEphemeralAgent } from '~/common';
import { PanelTransition } from '~/components/ui';
import VersionPanel from './Version/VersionPanel';
import { eventsFocusAtom } from './Events/focus';
import AgentPanel from './AgentPanel';
import store from '~/store';

export default function AgentPanelSwitch() {
  const conversation = useRecoilValue(store.conversationByIndex(0));
  const agentId = conversation?.agent_id ?? null;
  return (
    <AgentPanelProvider observeToolAuthorization={conversation != null}>
      <AgentPanelSwitchWithContext agentId={agentId} />
    </AgentPanelProvider>
  );
}

function AgentPanelSwitchWithContext({ agentId }: { agentId?: string | null }) {
  const { activePanel, setActivePanel, setCurrentAgentId } = useAgentPanelContext();
  /** A turn an event started asked to see its subscription: show that agent's builder. */
  const focused = useAtomValue(eventsFocusAtom)?.agentId;

  useEffect(() => {
    const agent_id = agentId ?? '';
    if (!isEphemeralAgent(agent_id)) {
      setCurrentAgentId(agent_id);
    }
  }, [setCurrentAgentId, agentId]);

  useEffect(() => {
    if (focused != null) {
      setCurrentAgentId(focused);
      setActivePanel(Panel.builder);
    }
  }, [setActivePanel, setCurrentAgentId, focused]);

  const version = activePanel === Panel.version;
  return (
    <PanelTransition
      id={version ? Panel.version : 'agent'}
      skipInitial
      className="flex min-h-0 flex-1 flex-col"
    >
      {version ? <VersionPanel /> : <AgentPanel />}
    </PanelTransition>
  );
}
