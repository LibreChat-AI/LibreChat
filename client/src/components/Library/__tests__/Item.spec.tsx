import React from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { PublishedArtifactDetail } from 'librechat-data-provider';
import Item from '../Item';

const mockUsePublishedArtifact = jest.fn();
const mockUnpublish = jest.fn();
const mockShowToast = jest.fn();

jest.mock('~/data-provider', () => ({
  usePublishedArtifact: (...args: unknown[]) => mockUsePublishedArtifact(...args),
  useUnpublishArtifact: () => ({ mutate: mockUnpublish, isLoading: false }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string>) =>
    values ? `${key}:${Object.values(values).join(',')}` : key,
  useDocumentTitle: jest.fn(),
}));

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockShowToast }),
}));

jest.mock('~/Providers', () => ({
  ArtifactsProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  EditorProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
jest.mock('~/components/Artifacts/ArtifactTabs', () => ({
  __esModule: true,
  default: ({ artifact }: { artifact: { content: string } }) => (
    <div data-testid="renderer">{artifact.content}</div>
  ),
}));
jest.mock('~/components/Artifacts/DownloadArtifact', () => ({
  __esModule: true,
  default: () => <button type="button" data-testid="download" />,
}));
jest.mock('~/components/Artifacts/Mermaid/Export', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('~/components/Chat/Menus/OpenSidebar', () => ({ __esModule: true, default: () => null }));

const detail: PublishedArtifactDetail = {
  id: 'item-1',
  title: 'Weekly signups',
  type: 'text/html',
  authorName: 'Ada',
  isOwner: true,
  size: 12,
  content: '<p>chart</p>',
  canUnpublish: true,
  source: { conversationId: 'convo-1', messageId: 'msg-1' },
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-01T10:00:00.000Z',
};

let path = '';
function Where() {
  path = useLocation().pathname;
  return null;
}

const renderItem = () =>
  render(
    <MemoryRouter initialEntries={['/artifacts/item-1']}>
      <Routes>
        <Route path="/artifacts/:artifactId" element={<Item />} />
        <Route path="/artifacts" element={<div data-testid="library-page" />} />
      </Routes>
      <Where />
    </MemoryRouter>,
  );

beforeEach(() => {
  mockUnpublish.mockReset();
  mockShowToast.mockReset();
  mockUsePublishedArtifact.mockReset();
});

describe('Item', () => {
  it('reads the item named in the address and shows a loading state', () => {
    mockUsePublishedArtifact.mockReturnValue({ isLoading: true });
    renderItem();
    expect(mockUsePublishedArtifact).toHaveBeenCalledWith('item-1');
    expect(screen.getByRole('status')).toHaveTextContent('com_ui_loading');
  });

  it('says when the item is gone or not the requester’s to open', () => {
    mockUsePublishedArtifact.mockReturnValue({ isLoading: false, data: undefined });
    renderItem();
    expect(screen.getByText('com_ui_library_not_found')).toBeInTheDocument();
  });

  it('renders the snapshot read-only with its details and the source chat', () => {
    mockUsePublishedArtifact.mockReturnValue({ isLoading: false, data: detail });
    renderItem();
    expect(screen.getByRole('heading', { name: 'Weekly signups' })).toBeInTheDocument();
    expect(screen.getByTestId('renderer')).toHaveTextContent('<p>chart</p>');
    expect(screen.getByTestId('download')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'com_ui_library_source_chat' })).toHaveAttribute(
      'href',
      '/c/convo-1',
    );
  });

  it('offers unpublish only to someone who may', () => {
    mockUsePublishedArtifact.mockReturnValue({
      isLoading: false,
      data: { ...detail, isOwner: false, canUnpublish: false, source: undefined },
    });
    renderItem();
    expect(screen.queryByTestId('library-unpublish')).toBeNull();
    expect(screen.queryByRole('link', { name: 'com_ui_library_source_chat' })).toBeNull();
  });

  it('asks before unpublishing, then returns to the library', async () => {
    mockUsePublishedArtifact.mockReturnValue({ isLoading: false, data: detail });
    mockUnpublish.mockImplementation((_id, { onSuccess }) => onSuccess());
    renderItem();

    fireEvent.click(screen.getByTestId('library-unpublish'));
    expect(
      await screen.findByText('com_ui_library_unpublish_confirm:Weekly signups'),
    ).toBeInTheDocument();
    const confirm = screen
      .getAllByRole('button', { name: 'com_ui_library_unpublish' })
      .find((button) => button.closest('[role="alertdialog"]'));
    fireEvent.click(confirm as HTMLElement);

    await waitFor(() => expect(path).toBe('/artifacts'));
    expect(mockUnpublish.mock.calls[0][0]).toBe('item-1');
    expect(mockShowToast).toHaveBeenCalledWith({
      status: 'success',
      message: 'com_ui_library_unpublished',
    });
  });
});
