import { useEffect, useRef } from 'react';
import { useAtomValue } from 'jotai';
import { useRecoilValue } from 'recoil';
import { EModelEndpoint } from 'librechat-data-provider';
import { AgentPanelProvider, useAgentPanelContext } from '~/Providers/AgentPanelContext';
import { activePanelAtom, retainedPanelAtom } from '~/Providers/ActivePanelContext';
import { useAskBeforeReplacing } from '~/components/Workspace/Page/guard';
import { Panel, isEphemeralAgent } from '~/common';
import { PanelTransition } from '~/components/ui';
import VersionPanel from './Version/VersionPanel';
import AgentPanel from './AgentPanel';
import store from '~/store';

export default function AgentPanelSwitch() {
  const conversation = useRecoilValue(store.conversationByIndex(0));
  const agentId = conversation?.agent_id ?? null;
  /* Kept mounted behind another section, the builder holds its form but observes nothing. */
  const shown = useAtomValue(activePanelAtom) === EModelEndpoint.agents;
  return (
    <AgentPanelProvider observeToolAuthorization={shown && conversation != null}>
      <AgentPanelSwitchWithContext agentId={agentId} />
    </AgentPanelProvider>
  );
}

function AgentPanelSwitchWithContext({ agentId }: { agentId?: string | null }) {
  const { activePanel, agent_id: selected, setCurrentAgentId } = useAgentPanelContext();
  const unsaved = useAtomValue(retainedPanelAtom) === EModelEndpoint.agents;
  const askBeforeReplacing = useAskBeforeReplacing(EModelEndpoint.agents);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;

  /* The builder follows the chat's agent, which can change from anywhere. */
  useEffect(() => {
    const agent_id = agentId ?? '';
    if (!isEphemeralAgent(agent_id) && agent_id !== selectedRef.current) {
      askBeforeReplacing(() => setCurrentAgentId(agent_id));
    }
  }, [askBeforeReplacing, setCurrentAgentId, agentId]);

  const version = activePanel === Panel.version;
  /* The builder plays its enter when it comes back from the history, not when it first opens. */
  const left = useRef(false);
  left.current = left.current || version;
  return (
    <>
      {/* Unsaved edits live in the builder's form, so it stays mounted behind the history. */}
      {(!version || unsaved) && (
        <PanelTransition
          id="agent"
          skipInitial={!left.current}
          hidden={version}
          className="flex min-h-0 flex-1 flex-col"
        >
          <AgentPanel />
        </PanelTransition>
      )}
      {version && (
        <PanelTransition id={Panel.version} className="flex min-h-0 flex-1 flex-col">
          <VersionPanel />
        </PanelTransition>
      )}
    </>
  );
}
