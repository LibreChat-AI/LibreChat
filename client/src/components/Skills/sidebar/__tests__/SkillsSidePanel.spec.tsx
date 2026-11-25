import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import { MemoryRouter } from 'react-router-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import { WorkspaceContext } from '~/components/Workspace/presentation';
import SkillsSidePanel from '../SkillsSidePanel';

const mockFetchNextPage = jest.fn();
const mockTrack = jest.fn();
let mockSidebarExpanded = true;
const mockUseNavScrolling = jest.fn((_options?: object) => ({
  containerRef: { current: null },
}));
const mockUseSkillsInfiniteQuery = jest.fn((_params?: object) => ({
  data: {
    pages: [{ skills: [], has_more: true, after: 'cursor-2' }],
  },
  isFetchingNextPage: false,
  fetchNextPage: mockFetchNextPage,
  isLoading: false,
}));

jest.mock('recoil', () => ({
  useRecoilValue: () => mockSidebarExpanded,
}));

jest.mock('~/Providers/TrackingContext', () => ({
  useProductTracking: () => mockTrack,
}));

jest.mock('~/store', () => ({
  __esModule: true,
  default: { sidebarExpanded: {} },
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useDebounce: (value: string) => value,
  useNavScrolling: (options: object) => mockUseNavScrolling(options),
}));

jest.mock('~/data-provider', () => ({
  useSkillsInfiniteQuery: (params?: object) => mockUseSkillsInfiniteQuery(params),
}));

jest.mock('~/components/ui', () => {
  const ReactModule = jest.requireActual<typeof import('react')>('react');
  const PanelContent = ReactModule.forwardRef<HTMLDivElement, { children?: React.ReactNode }>(
    ({ children }, ref) => <div ref={ref}>{children}</div>,
  );
  /** SkillList renders its body through Collapse, which keeps children mounted
   *  and marks them hidden when closed rather than unmounting them. */
  const Collapse = ({ open, children }: { open: boolean; children?: React.ReactNode }) => (
    <div aria-hidden={!open || undefined}>{children}</div>
  );
  const { default: ListLoading } = jest.requireActual<typeof import('~/components/ui/ListLoading')>(
    '~/components/ui/ListLoading',
  );
  return { PanelContent, Collapse, ListLoading };
});

jest.mock('../FilterSkills', () => ({
  __esModule: true,
  default: () => <div />,
}));

jest.mock('../../lists/SkillListItem', () => ({
  __esModule: true,
  default: () => null,
}));

describe('SkillsSidePanel', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSidebarExpanded = true;
  });

  it('records visible opens and reopening, but not a mounted hidden sidebar', () => {
    mockSidebarExpanded = false;
    const view = (
      <MemoryRouter>
        <SkillsSidePanel />
      </MemoryRouter>
    );
    const { rerender } = render(view);
    expect(mockTrack).not.toHaveBeenCalled();
    mockSidebarExpanded = true;
    rerender(
      <MemoryRouter>
        <SkillsSidePanel />
      </MemoryRouter>,
    );
    expect(mockTrack).toHaveBeenCalledTimes(1);
    expect(mockTrack).toHaveBeenLastCalledWith({
      name: 'librechat.skills.opened',
      feature: 'skills',
      entryPoint: 'sidebar',
    });
    rerender(
      <MemoryRouter>
        <SkillsSidePanel />
      </MemoryRouter>,
    );
    expect(mockTrack).toHaveBeenCalledTimes(1);
    mockSidebarExpanded = false;
    rerender(
      <MemoryRouter>
        <SkillsSidePanel />
      </MemoryRouter>,
    );
    mockSidebarExpanded = true;
    rerender(
      <MemoryRouter>
        <SkillsSidePanel />
      </MemoryRouter>,
    );
    expect(mockTrack).toHaveBeenCalledTimes(2);
  });

  it('records a route open when the workspace renders the panel as a page', () => {
    mockSidebarExpanded = false;
    render(
      <MemoryRouter>
        <WorkspaceContext.Provider value={true}>
          <SkillsSidePanel />
        </WorkspaceContext.Provider>
      </MemoryRouter>,
    );
    expect(mockTrack).toHaveBeenCalledTimes(1);
    expect(mockTrack).toHaveBeenLastCalledWith({
      name: 'librechat.skills.opened',
      feature: 'skills',
      entryPoint: 'route',
    });
  });

  it('does not record an open on the insights route', () => {
    render(
      <MemoryRouter initialEntries={['/workspace/insights']}>
        <SkillsSidePanel />
      </MemoryRouter>,
    );
    expect(mockTrack).not.toHaveBeenCalled();
  });

  it('disables automatic pagination while My Skills is collapsed', () => {
    render(
      <MemoryRouter>
        <SkillsSidePanel />
      </MemoryRouter>,
    );

    const toggle = screen.getByRole('button', { name: 'com_ui_my_skills' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(mockUseNavScrolling).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: true }),
    );

    fireEvent.click(toggle);

    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(mockUseNavScrolling).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: false }),
    );

    fireEvent.click(toggle);

    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(mockUseNavScrolling).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: true }),
    );
  });

  it('asks for a first page large enough to fill a tall panel', () => {
    render(
      <MemoryRouter>
        <SkillsSidePanel />
      </MemoryRouter>,
    );

    expect(mockUseSkillsInfiniteQuery).toHaveBeenCalledWith(expect.objectContaining({ limit: 50 }));
  });

  it('shows the shared loading footer only while the next page loads', () => {
    const { rerender } = render(
      <MemoryRouter>
        <SkillsSidePanel />
      </MemoryRouter>,
    );
    expect(screen.queryByRole('status')).not.toBeInTheDocument();

    mockUseSkillsInfiniteQuery.mockReturnValue({
      data: { pages: [{ skills: [], has_more: true, after: 'cursor-2' }] },
      isFetchingNextPage: true,
      fetchNextPage: mockFetchNextPage,
      isLoading: false,
    });
    rerender(
      <MemoryRouter>
        <SkillsSidePanel />
      </MemoryRouter>,
    );
    expect(screen.getByRole('status')).toHaveTextContent('com_ui_loading');
  });
});
