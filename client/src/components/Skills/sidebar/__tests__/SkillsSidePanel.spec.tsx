import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import { MemoryRouter } from 'react-router-dom';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useInfiniteQuery } from '@tanstack/react-query';
import SkillsSidePanel from '../SkillsSidePanel';

const mockFetchNextPage = jest.fn();
const mockUseNavScrolling = jest.fn((_options?: object) => ({
  containerRef: { current: null },
}));
const defaultSkillsQuery = () => ({
  data: {
    pages: [{ skills: [{ _id: 'writing' }], has_more: true, after: 'cursor-2' }],
  },
  isFetchingNextPage: false,
  fetchNextPage: mockFetchNextPage,
  isLoading: false,
});
const mockUseSkillsInfiniteQuery = jest.fn<unknown, [object?]>(defaultSkillsQuery);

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
  const PanelContent = ReactModule.forwardRef<
    HTMLDivElement,
    { children?: React.ReactNode; isLoading?: boolean; skeleton?: React.ReactNode }
  >(({ children, isLoading, skeleton }, ref) => (
    <div ref={ref}>{isLoading ? skeleton : children}</div>
  ));
  const { default: ListLoading } = jest.requireActual<typeof import('~/components/ui/ListLoading')>(
    '~/components/ui/ListLoading',
  );
  const LoadError = ({ title }: { title: string }) => <div role="alert">{title}</div>;
  return { PanelContent, ListLoading, LoadError, VirtualGrid: PanelContent };
});

jest.mock('../FilterSkills', () => ({
  __esModule: true,
  default: ({
    searchTerm,
    onSearchChange,
  }: {
    searchTerm: string;
    onSearchChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  }) => <input aria-label="search-skills" value={searchTerm} onChange={onSearchChange} />,
}));

jest.mock('../../lists/SkillListSkeleton', () => ({
  __esModule: true,
  default: () => <div data-testid="skills-skeleton" />,
}));

jest.mock('../../lists/SkillListItem', () => ({
  __esModule: true,
  default: ({ skill }: { skill: { _id: string } }) => <div data-testid={`skill-${skill._id}`} />,
}));

describe('SkillsSidePanel', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUseSkillsInfiniteQuery.mockImplementation(defaultSkillsQuery);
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

  it('drops a failed search error immediately and shows loading when the search changes', async () => {
    const client = new QueryClient({
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      defaultOptions: { queries: { retry: false } },
    });
    let resolveNext:
      | ((page: { skills: Array<{ _id: string }>; has_more: boolean }) => void)
      | null = null;
    const err = Object.assign(new Error('HTTP 503'), {
      isAxiosError: true,
      response: { status: 503 },
    });
    function useMockSkillsInfiniteQuery(params?: { search?: string }) {
      return useInfiniteQuery(
        ['skills', params?.search ?? ''],
        () => {
          if (!params?.search) {
            return Promise.reject(err);
          }
          return new Promise((resolve) => {
            resolveNext = resolve;
          });
        },
        { retry: false },
      );
    }
    mockUseSkillsInfiniteQuery.mockImplementation(useMockSkillsInfiniteQuery);

    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <SkillsSidePanel />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('com_ui_skills_list_load_error');
    });

    fireEvent.change(screen.getByLabelText('search-skills'), { target: { value: 'notes' } });

    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(screen.getByTestId('skills-skeleton')).toBeInTheDocument();
    });

    await act(async () => {
      resolveNext?.({ skills: [{ _id: 'notes' }], has_more: false });
    });
    await waitFor(() => {
      expect(screen.getByTestId('skill-notes')).toBeInTheDocument();
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    client.clear();
  });
});
