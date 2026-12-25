import React from 'react';
import { RecoilRoot } from 'recoil';
import { render } from '@testing-library/react';
import { EModelEndpoint } from 'librechat-data-provider';
import { createStore, Provider as JotaiProvider } from 'jotai';
import type { TConversation } from 'librechat-data-provider';
import { activePanelAtom } from '~/Providers/ActivePanelContext';
import store from '~/store';

const mockObserveToolAuthorization = jest.fn();
const mockSetCurrentAgentId = jest.fn();

jest.mock('~/Providers/AgentPanelContext', () => ({
  AgentPanelProvider: ({
    children,
    observeToolAuthorization,
  }: {
    children: React.ReactNode;
    observeToolAuthorization: boolean;
  }) => {
    mockObserveToolAuthorization(observeToolAuthorization);
    return children;
  },
  useAgentPanelContext: () => ({
    activePanel: 'builder',
    setCurrentAgentId: mockSetCurrentAgentId,
  }),
}));
jest.mock('./AgentPanel', () => () => null);
jest.mock('./Version/VersionPanel', () => () => null);

import AgentPanelSwitch from './AgentPanelSwitch';

function renderWithConversation(conversation?: TConversation) {
  const panels = createStore();
  panels.set(activePanelAtom, EModelEndpoint.agents);
  return render(
    <JotaiProvider store={panels}>
      <RecoilRoot
        initializeState={({ set }) => {
          if (conversation != null) {
            set(store.conversationByIndex(0), conversation);
          }
        }}
      >
        <AgentPanelSwitch />
      </RecoilRoot>
    </JotaiProvider>,
  );
}

describe('AgentPanelSwitch authorization observers', () => {
  beforeEach(() => jest.clearAllMocks());

  it('holds observers until the conversation is hydrated', () => {
    renderWithConversation();
    expect(mockObserveToolAuthorization).toHaveBeenLastCalledWith(false);
  });

  it('enables observers for a hydrated persistent agent', () => {
    renderWithConversation({
      conversationId: 'new',
      endpoint: EModelEndpoint.agents,
      agent_id: 'agent_1',
    } as TConversation);
    expect(mockObserveToolAuthorization).toHaveBeenLastCalledWith(true);
  });

  it('enables builder observers while chatting with an ephemeral agent', () => {
    renderWithConversation({
      conversationId: 'new',
      endpoint: EModelEndpoint.agents,
      agent_id: 'ephemeral',
    } as TConversation);
    expect(mockObserveToolAuthorization).toHaveBeenLastCalledWith(true);
    expect(mockSetCurrentAgentId).not.toHaveBeenCalled();
  });
});
