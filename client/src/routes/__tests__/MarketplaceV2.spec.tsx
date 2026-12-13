import React from 'react';
import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { Route, Routes, MemoryRouter } from 'react-router-dom';
import MarketplaceRoute from '../MarketplaceV2';

const mockStartup = jest.fn();

jest.mock('~/data-provider', () => ({ useGetStartupConfig: () => mockStartup() }));
jest.mock('~/hooks', () => ({ useHasAccess: () => true, useLocalize: () => (key: string) => key }));
jest.mock('~/hooks/AuthContext', () => ({
  useAuthContext: () => ({ user: { role: 'USER' }, roles: { USER: {} } }),
}));
jest.mock('~/hooks/Nav/useDrawerViewport', () => () => false);
jest.mock('~/components/SidePanel', () => ({
  SidePanelGroup: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
jest.mock('~/components/Chat/Menus/OpenSidebar', () => () => null);
jest.mock('../Marketplace', () => ({
  __esModule: true,
  default: () => <p>{'v1 page'}</p>,
  MarketplaceHostProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
jest.mock('~/components/Marketplace/Review', () => () => <p>{'review queue'}</p>);
jest.mock('~/components/Marketplace/Detail', () => () => <p>{'v2 detail'}</p>);
jest.mock('~/components/Marketplace/Marketplace', () => {
  const { useSearchParams } = jest.requireActual('react-router-dom');
  const Page = () => {
    const [params] = useSearchParams();
    return (
      <p>{`v2 page ${params.get('category')} ${params.get('q')} ${params.get('sort')} ${params.get('kind')}`}</p>
    );
  };
  return Page;
});

const renderAt = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/workspace/marketplace" element={<MarketplaceRoute />} />
        <Route path="/workspace/marketplace/l/:slug" element={<MarketplaceRoute />} />
        <Route path="/workspace/marketplace/:category" element={<MarketplaceRoute />} />
      </Routes>
    </MemoryRouter>,
  );

describe('Marketplace route', () => {
  describe('with the flag on', () => {
    beforeEach(() =>
      mockStartup.mockReturnValue({ data: { marketplaceV2: true }, isLoading: false }),
    );

    it('renders v2 at the marketplace address', () => {
      renderAt('/workspace/marketplace');
      expect(screen.getByText(/v2 page/)).toBeInTheDocument();
    });

    it('preselects the category a v1 category address names', () => {
      renderAt('/workspace/marketplace/code');
      expect(screen.getByText('v2 page code null null agent')).toBeInTheDocument();
    });

    it('selects the agents tab for every v1 category address', () => {
      renderAt('/workspace/marketplace/all');
      expect(screen.getByText('v2 page null null null agent')).toBeInTheDocument();
    });

    it('sends the v1 Top Picks address to the page with the promoted rail', () => {
      renderAt('/workspace/marketplace/promoted');
      expect(screen.getByText('v2 page null null null null')).toBeInTheDocument();
    });

    it('keeps the search and sort of a v1 category address', () => {
      renderAt('/workspace/marketplace/code?q=bot&sort=popular');
      expect(screen.getByText('v2 page code bot popular agent')).toBeInTheDocument();
    });

    it('opens a listing and the review queue', () => {
      renderAt('/workspace/marketplace/l/my-agent');
      expect(screen.getByText('v2 detail')).toBeInTheDocument();
      renderAt('/workspace/marketplace/review');
      expect(screen.getByText('review queue')).toBeInTheDocument();
    });
  });

  describe('with the flag off', () => {
    beforeEach(() =>
      mockStartup.mockReturnValue({ data: { marketplaceV2: false }, isLoading: false }),
    );

    it('renders v1 for the marketplace and a category', () => {
      renderAt('/workspace/marketplace');
      expect(screen.getByText('v1 page')).toBeInTheDocument();
      renderAt('/workspace/marketplace/code');
      expect(screen.getAllByText('v1 page')).toHaveLength(2);
    });

    it('sends a listing address to the v1 page', () => {
      renderAt('/workspace/marketplace/l/my-agent');
      expect(screen.getByText('v1 page')).toBeInTheDocument();
    });
  });
});
