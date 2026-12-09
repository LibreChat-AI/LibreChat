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

describe('InsightsRedirect', () => {
  it('opens an old agent link on that agent', async () => {
    render(
      <RecoilRoot>
        <Provider>
          <MemoryRouter initialEntries={['/insights?scope=agents&agentIds=agent-a']}>
            <Routes>
              <Route path="/insights" element={<InsightsRedirect />} />
              <Route path="/workspace/insights" element={<Page />} />
            </Routes>
          </MemoryRouter>
        </Provider>
      </RecoilRoot>,
    );

    expect(await screen.findByText('agent:agent-a')).toBeInTheDocument();
  });
});
