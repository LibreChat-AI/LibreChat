import React from 'react';
import axios from 'axios';
import { Provider } from 'jotai';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ConversationImportJob } from 'librechat-data-provider';
import ImportConversations from '../ImportConversations';
import { initializeI18n } from '~/locales/i18n';

jest.mock('~/hooks', () => ({
  useLocalize: jest.requireActual('~/hooks/useLocalize').default,
}));
jest.mock('~/hooks/AuthContext', () => ({ useAuthContext: () => ({ user: { id: 'alice' } }) }));
jest.mock('~/data-provider', () => ({ useGetStartupConfig: () => ({ data: {} }) }));

beforeAll(async () => {
  await initializeI18n();
});

afterEach(() => {
  jest.restoreAllMocks();
  localStorage.clear();
});

it('restores a preview and lets the user confirm the import and dismiss its result', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let job: ConversationImportJob | null = {
    id: 'one',
    state: 'ready',
    format: 'Claude',
    total: 2,
    imported: 0,
    skipped: 0,
  };
  jest.spyOn(axios, 'get').mockImplementation(async () => ({ data: { job } }));
  jest.spyOn(axios, 'post').mockImplementation(async (url, body) => {
    if (typeof body !== 'string') {
      throw new Error('Expected a JSON request');
    }
    const { action } = JSON.parse(body);
    if (!job || !url.endsWith('/' + job.id)) {
      throw new Error('Unknown import');
    }
    job = action === 'confirm' ? { ...job, state: 'completed', imported: 2 } : null;
    return { data: { job } };
  });
  render(
    <Provider>
      <QueryClientProvider client={client}>
        <ImportConversations />
      </QueryClientProvider>
    </Provider>,
  );
  expect(await screen.findByText('Claude · 2 conversations')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Import' }));
  expect(await screen.findByText('2 imported, 0 skipped')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Done' }));
  expect(await screen.findByRole('button', { name: 'Choose file' })).toBeEnabled();
  client.clear();
});
