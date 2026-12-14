import React from 'react';
import { RecoilRoot } from 'recoil';
import { Provider, useAtomValue } from 'jotai';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { insightsFiltersAtom } from '~/components/Insights/state';
import { activePanelAtom } from '~/Providers/ActivePanelContext';
import InsightsLink from '../InsightsLink';

let mockWorkspace = true;
jest.mock('~/hooks/Nav/useWorkspacePresentation', () => ({
  __esModule: true,
  default: () => mockWorkspace,
}));

function Page() {
  const filters = useAtomValue(insightsFiltersAtom);
  return <p>{filters.scope}</p>;
}

/** The chat a panel-mode link lands on, showing which panel the sidebar opened. */
function Chat() {
  const filters = useAtomValue(insightsFiltersAtom);
  const panel = useAtomValue(activePanelAtom);
  return <p>{`${panel} ${filters.scope}`}</p>;
}

const open = (entry: string) =>
  render(
    <RecoilRoot>
      <Provider>
        <MemoryRouter initialEntries={[entry]}>
          <Routes>
            <Route path="/insights" element={<InsightsLink />} />
            <Route path="/workspace/insights" element={<Page />} />
            <Route path="/c/new" element={<Chat />} />
          </Routes>
        </MemoryRouter>
      </Provider>
    </RecoilRoot>,
  );

describe('InsightsLink', () => {
  beforeEach(() => {
    mockWorkspace = true;
  });

  it('opens the Insights panel over a new chat when the sidebar sits beside it', async () => {
    mockWorkspace = false;
    open('/insights?agentIds=agent-a');
    expect(await screen.findByText('insights agent:agent-a')).toBeInTheDocument();
  });

  it('opens a whole-deployment link on the deployment even when it names an agent', async () => {
    open('/insights?scope=all&agentIds=agent-a');
    expect(await screen.findByText('all')).toBeInTheDocument();
  });

  it('opens an old agent link on that agent', async () => {
    open('/insights?scope=agents&agentIds=agent-a');
    expect(await screen.findByText('agent:agent-a')).toBeInTheDocument();
  });
});
