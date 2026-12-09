import React from 'react';
import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { Route, Routes, MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import MarketplaceV2Route from '../MarketplaceV2';

const mockStartup = jest.fn();
const mockList = jest.fn();

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => mockStartup(),
  useListingsInfiniteQuery: (...args: unknown[]) => mockList(...args),
  usePromotedListingsQuery: () => ({ data: undefined }),
}));
jest.mock('~/hooks', () => ({ useHasAccess: () => true, useLocalize: () => (key: string) => key }));
jest.mock('~/hooks/AuthContext', () => ({
  useAuthContext: () => ({ user: { role: 'USER' }, roles: { USER: {} } }),
}));
jest.mock('~/hooks/Nav/useDrawerViewport', () => () => false);
jest.mock('~/components/SidePanel', () => ({
  SidePanelGroup: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
jest.mock('~/components/Chat/Menus/OpenSidebar', () => () => null);
jest.mock('~/components/Marketplace/Marketplace', () => () => <div data-testid="v2-page" />);
jest.mock('~/components/Marketplace/Detail', () => () => <div data-testid="v2-detail" />);

const renderAt = (path: string) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/workspace/marketplace/v2" element={<MarketplaceV2Route />} />
          <Route path="/workspace/marketplace" element={<div data-testid="v1-page" />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

describe('MarketplaceV2Route', () => {
  it('hands back to the v1 page and loads nothing while the flag is off', () => {
    mockStartup.mockReturnValue({ data: { marketplaceV2: false }, isLoading: false });
    renderAt('/workspace/marketplace/v2');
    expect(screen.getByTestId('v1-page')).toBeInTheDocument();
    expect(mockList).not.toHaveBeenCalled();
  });

  it('shows the v2 page when the flag is on', () => {
    mockStartup.mockReturnValue({ data: { marketplaceV2: true }, isLoading: false });
    renderAt('/workspace/marketplace/v2');
    expect(screen.getByTestId('v2-page')).toBeInTheDocument();
  });
});
