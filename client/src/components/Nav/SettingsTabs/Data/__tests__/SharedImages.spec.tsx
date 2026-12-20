import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { ToastProvider } from '@librechat/client';
import userEvent from '@testing-library/user-event';
import { dataService } from 'librechat-data-provider';
import { render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import SharedImages from '../SharedImages';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: { ...actual.dataService, listSharedImages: jest.fn() },
  };
});

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
  Trans: ({ i18nKey }: { i18nKey: string }) => i18nKey,
}));

function renderImages() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ToastProvider>
          <SharedImages />
        </ToastProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const list = jest.mocked(dataService.listSharedImages);

beforeEach(() => list.mockReset());

test('loads the next share page rather than falsely reporting no shared images', async () => {
  list.mockResolvedValueOnce({ images: [], nextCursor: 'next', hasNextPage: true });
  list.mockResolvedValueOnce({
    images: [
      {
        file_id: 'image-1',
        filename: 'visible.png',
        shareId: 'share-1',
        shareTitle: 'Conversation',
        conversationId: 'chat-1',
        createdAt: new Date('2026-07-01'),
      },
    ],
    nextCursor: null,
    hasNextPage: false,
  });
  const user = userEvent.setup();
  renderImages();
  await user.click(screen.getByRole('button', { name: 'com_nav_shared_images' }));
  const dialog = await screen.findByRole('dialog', { name: 'com_nav_shared_images' });
  const more = await within(dialog).findByRole('button', { name: 'com_ui_load_more' });
  expect(within(dialog).queryByText('com_ui_shared_images_empty')).not.toBeInTheDocument();
  await user.click(more);
  expect(await within(dialog).findByText('visible.png')).toBeInTheDocument();
  expect(list).toHaveBeenLastCalledWith({ pageSize: 50, cursor: 'next' });
});

test('shows the error instead of the empty state when the inventory fails', async () => {
  list.mockRejectedValueOnce(new Error('inventory unavailable'));
  const user = userEvent.setup();
  renderImages();
  await user.click(screen.getByRole('button', { name: 'com_nav_shared_images' }));
  const dialog = await screen.findByRole('dialog', { name: 'com_nav_shared_images' });
  expect(await within(dialog).findByText('com_ui_shared_images_load_error')).toBeInTheDocument();
  expect(within(dialog).queryByText('com_ui_shared_images_empty')).not.toBeInTheDocument();
});
