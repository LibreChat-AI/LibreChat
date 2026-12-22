import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import { MemoryRouter } from 'react-router-dom';
import { render, screen } from '@testing-library/react';
import SkillsSidePanel from '../SkillsSidePanel';

const mockFetchNextPage = jest.fn();
const mockUseNavScrolling = jest.fn((_options?: object) => ({
  containerRef: { current: null },
}));
const mockUseSkillsInfiniteQuery = jest.fn((_params?: object) => ({
  data: {
    pages: [{ skills: [{ _id: 'writing' }], has_more: true, after: 'cursor-2' }],
  },
  isFetchingNextPage: false,
  fetchNextPage: mockFetchNextPage,
  isLoading: false,
}));

let mockSidebarExpanded = true;

jest.mock('recoil', () => ({
  useRecoilValue: () => mockSidebarExpanded,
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
  const { default: ListLoading } = jest.requireActual<typeof import('~/components/ui/ListLoading')>(
    '~/components/ui/ListLoading',
  );
  return { PanelContent, ListLoading, VirtualGrid: PanelContent };
});

jest.mock('../FilterSkills', () => ({
  __esModule: true,
  default: () => <div />,
}));

jest.mock('../../lists/SkillListItem', () => ({
  __esModule: true,
  default: ({ skill }: { skill: { _id: string } }) => <div data-testid={`skill-${skill._id}`} />,
}));

describe('SkillsSidePanel', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSidebarExpanded = true;
  });

  it('lists skills directly without a redundant My Skills group header and gates pagination on sidebar state', () => {
    const { rerender } = render(
      <MemoryRouter>
        <SkillsSidePanel />
      </MemoryRouter>,
    );

    expect(screen.getByTestId('skill-writing')).toBeInTheDocument();
    expect(screen.queryByText('com_ui_my_skills')).not.toBeInTheDocument();
    expect(mockUseNavScrolling).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: true }),
    );

    mockSidebarExpanded = false;
    rerender(
      <MemoryRouter>
        <SkillsSidePanel />
      </MemoryRouter>,
    );

    expect(mockUseNavScrolling).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: false }),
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
