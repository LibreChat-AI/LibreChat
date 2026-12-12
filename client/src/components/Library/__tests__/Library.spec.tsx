import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { render, screen, fireEvent } from '@testing-library/react';
import type { PublishedArtifact } from 'librechat-data-provider';
import Library from '../Library';

const mockUsePublishedArtifacts = jest.fn();
const mockRefetch = jest.fn();
let mockCanUse = true;

jest.mock('~/data-provider', () => ({
  usePublishedArtifacts: (...args: unknown[]) => mockUsePublishedArtifacts(...args),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useHasAccess: () => mockCanUse,
  useAuthContext: () => ({ user: { id: 'u1', role: 'USER' } }),
  useDebounce: (value: string) => value,
  useDocumentTitle: jest.fn(),
}));

jest.mock('~/components/Chat/Menus/OpenSidebar', () => () => null);
jest.mock('../Settings', () => () => <div data-testid="library-settings" />);

const item: PublishedArtifact = {
  id: 'item-1',
  title: 'Weekly signups',
  description: 'Signups per day',
  type: 'text/html',
  authorName: 'Ada',
  isOwner: true,
  size: 12,
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-01T10:00:00.000Z',
};

function listState(overrides: Record<string, unknown> = {}) {
  return {
    data: undefined,
    isLoading: false,
    isError: false,
    hasNextPage: false,
    isFetchingNextPage: false,
    fetchNextPage: jest.fn(),
    refetch: mockRefetch,
    ...overrides,
  };
}

const page = (artifacts: PublishedArtifact[], canListAll = false) => ({
  pages: [{ artifacts, nextCursor: null, canListAll }],
});

const renderLibrary = () =>
  render(
    <MemoryRouter>
      <Library />
    </MemoryRouter>,
  );

beforeEach(() => {
  mockCanUse = true;
  mockRefetch.mockReset();
  mockUsePublishedArtifacts.mockReset();
});

describe('Library', () => {
  it('renders nothing for a role without the library', () => {
    mockCanUse = false;
    mockUsePublishedArtifacts.mockReturnValue(listState());
    const { container } = renderLibrary();
    expect(container).toBeEmptyDOMElement();
  });

  it('shows a loading state', () => {
    mockUsePublishedArtifacts.mockReturnValue(listState({ isLoading: true }));
    renderLibrary();
    expect(screen.getByRole('status')).toHaveTextContent('com_ui_loading');
  });

  it('shows an empty library', () => {
    mockUsePublishedArtifacts.mockReturnValue(listState({ data: page([]) }));
    renderLibrary();
    expect(screen.getByText('com_ui_library_empty')).toBeInTheDocument();
  });

  it('lists items as links to their page', () => {
    mockUsePublishedArtifacts.mockReturnValue(listState({ data: page([item]) }));
    renderLibrary();
    const link = screen.getByTestId('library-item');
    expect(link).toHaveAttribute('href', '/artifacts/item-1');
    expect(link).toHaveTextContent('Weekly signups');
    expect(link).toHaveTextContent('com_ui_artifact_format_html · Ada');
  });

  it('offers a retry when the list fails', () => {
    mockUsePublishedArtifacts.mockReturnValue(listState({ isError: true }));
    renderLibrary();
    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_library_list_error');
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(mockRefetch).toHaveBeenCalled();
  });

  it('filters by type and says when nothing matches', () => {
    mockUsePublishedArtifacts.mockReturnValue(listState({ data: page([]) }));
    renderLibrary();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_artifact_format_diagram' }));

    expect(mockUsePublishedArtifacts).toHaveBeenLastCalledWith(
      { search: undefined, type: 'application/vnd.mermaid', scope: 'mine' },
      true,
    );
    expect(screen.getByRole('button', { name: 'com_ui_artifact_format_diagram' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByText('com_ui_library_no_match')).toBeInTheDocument();
  });

  it('offers every item only to someone who may list them all', () => {
    mockUsePublishedArtifacts.mockReturnValue(listState({ data: page([item]) }));
    const { unmount } = renderLibrary();
    expect(screen.queryByRole('button', { name: 'com_ui_library_all' })).toBeNull();
    unmount();

    mockUsePublishedArtifacts.mockReturnValue(listState({ data: page([item], true) }));
    renderLibrary();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_library_all' }));
    expect(mockUsePublishedArtifacts).toHaveBeenLastCalledWith(
      expect.objectContaining({ scope: 'all' }),
      true,
    );
  });
});
