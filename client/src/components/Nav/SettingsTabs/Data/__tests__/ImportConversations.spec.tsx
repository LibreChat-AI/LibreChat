import React from 'react';
import axios from 'axios';
import { Provider } from 'jotai';
import { QueryKeys } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ConversationImportJob } from 'librechat-data-provider';
import { changeLanguageSafely, initializeI18n } from '~/locales/i18n';
import ImportConversations from '../ImportConversations';
import { ImportMonitor } from '~/data-provider/Imports';

jest.mock('~/hooks', () => ({
  useLocalize: jest.requireActual('~/hooks/useLocalize').default,
}));
jest.mock('~/hooks/AuthContext', () => ({ useAuthContext: () => ({ user: { id: 'alice' } }) }));
jest.mock('~/data-provider', () => ({ useGetStartupConfig: () => ({ data: {} }) }));

beforeAll(async () => {
  await initializeI18n();
});

afterEach(async () => {
  await changeLanguageSafely('en');
  jest.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

it('recovers a lost confirmation response, refreshes file lists and dismisses the result', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const files = [
    [QueryKeys.fileCatalog, { view: 'all' }],
    [QueryKeys.filesPage, { page: 1 }],
  ];
  for (const key of files) {
    client.setQueryData(key, []);
  }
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
    if (action === 'confirm') {
      job = { ...job, state: 'completed', imported: 2 };
      throw new Error('Connection lost after confirmation');
    }
    job = null;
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
  for (const key of files) {
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  }
  fireEvent.click(screen.getByRole('button', { name: 'Done' }));
  expect(await screen.findByRole('button', { name: 'Choose file' })).toBeEnabled();
  client.clear();
});

it('keeps both counts of a partial import in another language', async () => {
  await changeLanguageSafely('de');
  const client = new QueryClient();
  const job: ConversationImportJob = {
    id: 'partial',
    state: 'completed',
    total: 4,
    imported: 3,
    skipped: 1,
  };
  jest.spyOn(axios, 'get').mockResolvedValue({ data: { job } });
  render(
    <Provider>
      <QueryClientProvider client={client}>
        <ImportConversations />
      </QueryClientProvider>
    </Provider>,
  );
  const result = await screen.findByText(/3\D+1/);
  expect(result).toHaveAttribute('role', 'status');
  client.clear();
});

it('refreshes lists when the monitor resumes after another tab dismissed the import', async () => {
  const client = new QueryClient();
  const conversations = [QueryKeys.allConversations];
  const files = [QueryKeys.filesPage];
  client.setQueryData(conversations, []);
  client.setQueryData(files, []);
  let job: ConversationImportJob | null = {
    id: 'active',
    state: 'importing',
    total: 2,
    imported: 0,
    skipped: 0,
  };
  jest.spyOn(axios, 'get').mockImplementation(async () => ({ data: { job } }));
  const mount = (view: React.ReactNode) =>
    render(
      <Provider>
        <QueryClientProvider client={client}>{view}</QueryClientProvider>
      </Provider>,
    );
  const settings = mount(<ImportConversations />);
  await screen.findByRole('progressbar');
  settings.unmount();
  expect(client.getQueryState(conversations)?.isInvalidated).toBe(false);
  job = null;
  mount(<ImportMonitor />);
  await waitFor(() => expect(client.getQueryState(conversations)?.isInvalidated).toBe(true));
  expect(client.getQueryState(files)?.isInvalidated).toBe(true);
  client.clear();
});

it('refreshes the open preview when another tab imports and dismisses between polls', async () => {
  const client = new QueryClient();
  const conversations = [QueryKeys.allConversations];
  client.setQueryData(conversations, []);
  let job: ConversationImportJob | null = {
    id: 'preview',
    state: 'ready',
    format: 'Claude',
    total: 1,
    imported: 0,
    skipped: 0,
  };
  jest.spyOn(axios, 'get').mockImplementation(async () => ({ data: { job } }));
  render(
    <Provider>
      <QueryClientProvider client={client}>
        <ImportConversations />
      </QueryClientProvider>
    </Provider>,
  );
  await screen.findByRole('button', { name: 'Import' });
  expect(client.getQueryState(conversations)?.isInvalidated).toBe(false);
  job = null;
  await client.refetchQueries([QueryKeys.conversationImport]);
  await screen.findByRole('button', { name: 'Choose file' });
  expect(client.getQueryState(conversations)?.isInvalidated).toBe(true);
  client.setQueryData(conversations, []);
  await client.refetchQueries([QueryKeys.conversationImport]);
  expect(client.getQueryState(conversations)?.isInvalidated).toBe(false);
  client.clear();
});

it('keeps loaded import controls visible on poll error, retries, and omits Retry on 403', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retryDelay: 0 } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  const preview: ConversationImportJob = {
    id: 'preview',
    state: 'ready',
    format: 'Claude',
    total: 3,
    imported: 0,
    skipped: 0,
  };
  const getSpy = jest
    .spyOn(axios, 'get')
    .mockResolvedValueOnce({ data: { job: preview } })
    .mockRejectedValueOnce(new Error('poll down'))
    .mockRejectedValueOnce(new Error('poll down retry'))
    .mockResolvedValueOnce({ data: { job: preview } });

  const { unmount } = render(
    <Provider>
      <QueryClientProvider client={client}>
        <ImportConversations />
      </QueryClientProvider>
    </Provider>,
  );
  expect(await screen.findByRole('button', { name: 'Import' })).toBeInTheDocument();

  await client.refetchQueries([QueryKeys.conversationImport]);
  expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load import progress");
  expect(screen.getByRole('button', { name: 'Import' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  expect(screen.getByRole('button', { name: 'Import' })).toBeInTheDocument();
  unmount();
  client.clear();

  const forbiddenClient = new QueryClient({
    defaultOptions: { queries: { retryDelay: 0 } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  const forbidden = { isAxiosError: true, response: { status: 403 } };
  getSpy.mockRejectedValueOnce(forbidden).mockRejectedValueOnce(forbidden);
  render(
    <Provider>
      <QueryClientProvider client={forbiddenClient}>
        <ImportConversations />
      </QueryClientProvider>
    </Provider>,
  );
  expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load import progress");
  expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  forbiddenClient.clear();
});
