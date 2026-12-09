import React from 'react';
import { RecoilRoot } from 'recoil';
import { Provider, useAtomValue } from 'jotai';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { insightsFiltersAtom } from '../state';
import InsightsRedirect from '../Redirect';

jest.mock('~/hooks/Nav/useWorkspacePresentation', () => ({
  __esModule: true,
  default: () => true,
}));

function Page() {
  const filters = useAtomValue(insightsFiltersAtom);
  return <p>{filters.scope}</p>;
}

const open = (entry: string) =>
  render(
    <RecoilRoot>
      <Provider>
        <MemoryRouter initialEntries={[entry]}>
          <Routes>
            <Route path="/insights" element={<InsightsRedirect />} />
            <Route path="/workspace/insights" element={<Page />} />
          </Routes>
        </MemoryRouter>
      </Provider>
    </RecoilRoot>,
  );

describe('InsightsRedirect', () => {
  it('opens a whole-deployment link on the deployment even when it names an agent', async () => {
    open('/insights?scope=all&agentIds=agent-a');
    expect(await screen.findByText('all')).toBeInTheDocument();
  });

  it('opens an old agent link on that agent', async () => {
    open('/insights?scope=agents&agentIds=agent-a');
    expect(await screen.findByText('agent:agent-a')).toBeInTheDocument();
  });
});
