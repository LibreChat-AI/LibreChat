import React from 'react';
import { RecoilRoot } from 'recoil';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/extend-expect';
import { render, screen } from '@testing-library/react';
import type { SearchResultData } from 'librechat-data-provider';
import { SearchContext } from '~/Providers';
import Sources from '../Sources';

const mockDownload = jest.fn().mockResolvedValue({ data: 'blob:test' });
const mockShowToast = jest.fn();

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, params?: Record<string, unknown>) =>
    params?.count != null ? `${key}:${params.count}` : key,
}));

jest.mock('~/data-provider', () => ({
  useFileDownload: () => ({ refetch: mockDownload }),
}));

jest.mock('@librechat/client', () => {
  const actual = jest.requireActual('@librechat/client');
  return {
    ...actual,
    useToastContext: () => ({ showToast: mockShowToast }),
  };
});

jest.mock('@librechat/chat/components', () => ({
  ...jest.requireActual('@librechat/chat/components'),
  StackedFavicons: () => <span data-testid="stacked-favicons" />,
}));

jest.mock('~/components/Web/SourceHovercard', () => ({
  FaviconImage: () => <span data-testid="favicon" />,
  getCleanDomain: (url: string) => url.replace(/^https?:\/\//, '').split('/')[0],
}));

const searchResults: Record<string, SearchResultData> = {
  '0': {
    turn: 0,
    organic: [
      { link: 'https://one.example/a', title: 'Source One', snippet: 'Snippet one' },
      { link: 'https://two.example/b', title: 'Source Two', snippet: 'Snippet two' },
      { link: 'https://three.example/c', title: 'Source Three', snippet: 'Snippet three' },
      { link: 'https://four.example/d', title: 'Source Four', snippet: 'Snippet four' },
    ],
    images: [{ imageUrl: 'https://img.example/1.png', title: 'Diagram One' }],
    references: [
      {
        type: 'file',
        fileId: 'f1',
        title: 'Remote.pdf',
        pages: [1],
        metadata: { storageType: 's3' },
      },
      {
        type: 'file',
        fileId: 'f2',
        title: 'Local.pdf',
        pages: [2],
        metadata: { storageType: 'local' },
      },
      {
        type: 'file',
        fileId: 'f3',
        title: 'Spec.pdf',
        pages: [1],
        metadata: { storageType: 's3' },
      },
      {
        type: 'file',
        fileId: 'f4',
        title: 'Notes.pdf',
        pages: [3],
        metadata: { storageType: 's3' },
      },
      {
        type: 'file',
        fileId: 'f5',
        title: 'Archive.pdf',
        pages: [1],
        metadata: { storageType: 's3' },
      },
    ],
  } as unknown as SearchResultData,
};

describe('Web Sources narrowed transitions', () => {
  beforeEach(() => {
    mockDownload.mockClear();
    mockShowToast.mockClear();
  });

  test('renders source, image, and file cards without transition-all and preserves local-file and modal behavior', async () => {
    const user = userEvent.setup();
    const { container } = render(
      <RecoilRoot>
        <SearchContext.Provider value={{ searchResults }}>
          <Sources messageId="msg-1" conversationId="convo-1" />
        </SearchContext.Provider>
      </RecoilRoot>,
    );

    const firstSourceLink = screen.getByText('Source One').closest('a') as HTMLElement;
    expect(firstSourceLink).toHaveClass('transition-colors', 'motion-reduce:transition-none');
    expect(firstSourceLink).not.toHaveClass('transition-all');

    const moreSourcesButton = screen.getByText('com_sources_more_sources:1').closest('button')!;
    const moreSourcesSurface = moreSourcesButton.firstElementChild as HTMLElement;
    expect(moreSourcesSurface).toHaveClass('transition-colors', 'motion-reduce:transition-none');
    expect(moreSourcesButton).not.toHaveClass('transition-all');
    expect(moreSourcesSurface).not.toHaveClass('transition-all');

    // Images tab
    await user.click(screen.getByText('com_sources_tab_images'));
    const imageLink = screen.getByAltText('Diagram One').closest('a') as HTMLElement;
    expect(imageLink).toHaveClass('transition-colors', 'motion-reduce:transition-none');
    expect(imageLink).not.toHaveClass('transition-all');

    // Files tab
    await user.click(screen.getByText('com_sources_tab_files'));
    const localButton = screen.getByText('Local.pdf').closest('button') as HTMLElement;
    expect(localButton).toHaveClass(
      'transition-reveal',
      'cursor-default',
      'motion-reduce:transition-none',
    );
    expect(localButton).not.toHaveClass('hover:bg-surface-tertiary');
    await user.click(localButton);
    expect(mockDownload).not.toHaveBeenCalled();

    const moreFiles = screen.getByText('com_sources_more_files:2').closest('button')!;
    expect(moreFiles.firstElementChild).toHaveClass(
      'transition-colors',
      'motion-reduce:transition-none',
    );
    expect(moreFiles).not.toHaveClass('transition-all');
    await user.click(moreFiles);

    const dialog = screen.getByRole('dialog');
    expect(dialog.querySelectorAll('[class*="transition-all"]')).toHaveLength(0);
    expect(container.querySelectorAll('[class*="transition-all"]')).toHaveLength(0);
  });

  test('shows ErrorCard on render error and clears it when messageId changes', () => {
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const brokenResults = {
      '0': {
        get organic() {
          throw new Error('corrupt search result');
        },
      },
    } as unknown as Record<string, SearchResultData>;

    const { rerender } = render(
      <RecoilRoot>
        <SearchContext.Provider value={{ searchResults: brokenResults }}>
          <Sources messageId="msg-1" conversationId="convo-1" />
        </SearchContext.Provider>
      </RecoilRoot>,
    );

    expect(screen.getByRole('alert')).toHaveTextContent('com_sources_temporarily_unavailable');
    expect(screen.getByRole('button', { name: 'com_ui_reload_page' })).toBeInTheDocument();

    rerender(
      <RecoilRoot>
        <SearchContext.Provider value={{ searchResults }}>
          <Sources messageId="msg-2" conversationId="convo-1" />
        </SearchContext.Provider>
      </RecoilRoot>,
    );

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('Source One')).toBeInTheDocument();
    consoleSpy.mockRestore();
  });
});
