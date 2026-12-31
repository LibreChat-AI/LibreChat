import { v4 } from 'uuid';
import { AxiosError, AxiosHeaders } from 'axios';
import userEvent from '@testing-library/user-event';
import { QueryKeys, dataService } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import type { TArtifactRecords, TStartupConfig } from 'librechat-data-provider';
import type { Desk, PageReply, PageCall } from '../../live/desk';
import type { BrowserAnswer } from '../../live/browser';
import { createDesk } from '../../live/desk';
import Access from '../Access';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getArtifactRecords: jest.fn(),
      changeArtifactRecord: jest.fn(),
    },
  };
});
let mockUser: string;
let mockStartup: Partial<TStartupConfig>;
let mockBrowser: BrowserAnswer;
jest.mock('../../live/browser', () => ({ checkBrowser: async () => mockBrowser }));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: mockStartup }),
  useGetUserQuery: () => ({ data: { id: mockUser } }),
}));

const list = jest.mocked(dataService.getArtifactRecords);
const save = jest.mocked(dataService.changeArtifactRecord);
const reload = jest.fn();
const empty: TArtifactRecords = { revision: 'empty', rows: [], canAdd: true, canEdit: false };
const values = { shipment: 'West 42', sent: true, quantity: 2 };
const row = { id: v4(), revision: v4(), values };
const existing = { ...empty, rows: [row], revision: 'one' };
let client: QueryClient;
let desk: Desk;
const button = (name: string) => screen.getByRole('button', { name });
const ask = (
  name: string,
  params: PageCall['params'] = {},
  signal = new AbortController().signal,
) => desk.take({ name, params, isFresh: false }, signal);

function show() {
  const content = () => (
    <QueryClientProvider client={client}>
      <Access
        artifactId="shipping"
        version={3}
        origin="https://artifacts.example.com"
        desk={desk}
        isHidden={false}
        onReload={reload}
      />
    </QueryClientProvider>
  );
  const { rerender } = render(content());
  return () => rerender(content());
}

const allow = async (count = 0) => {
  await userEvent.click(button('Show records'));
  await screen.findByText(`Shared records (${count})`);
};

function request(name: string, params: PageCall['params'], signal?: AbortSignal) {
  let answer: Promise<PageReply>;
  act(() => {
    answer = ask(name, params, signal);
  });
  return () => answer;
}

beforeEach(() => {
  jest.resetAllMocks();
  mockStartup = { exhibitsRecords: { refreshSeconds: 5 } };
  mockBrowser = 'able';
  mockUser = 'ana';
  client = new QueryClient({ logger: { log: () => {}, warn: () => {}, error: () => {} } });
  desk = createDesk();
  list.mockResolvedValue(empty);
  save.mockResolvedValue(null);
});

it('waits for approval and a working browser check, and starts again after hiding', async () => {
  const early = ask('records');
  mockBrowser = 'unproven';
  show();
  expect(list).not.toHaveBeenCalled();
  await userEvent.click(button('Show records'));
  expect(list).not.toHaveBeenCalled();
  mockBrowser = 'able';
  await userEvent.click(button('Retry'));
  await screen.findByText('Shared records (0)');
  expect(await early).toMatchObject({
    answer: { ok: true, result: { structuredContent: { rows: [], canAdd: true, canEdit: false } } },
    refresh: 5,
  });
  await userEvent.click(button('Hide records'));
  expect(reload).toHaveBeenCalledTimes(1);
  await waitFor(() =>
    expect(client.getQueryData([QueryKeys.artifactRecords, 'ana', 'shipping', 3])).toBeUndefined(),
  );
  list.mockResolvedValue(existing);
  await allow(1);
  expect(list).toHaveBeenLastCalledWith('shipping', 3, 'ana', undefined, expect.any(AbortSignal));
});

it('gives the page no data on an unsupported browser or when disabled', async () => {
  mockBrowser = 'other';
  const update = show();
  await userEvent.click(button('Show records'));
  expect(await ask('records')).toMatchObject({ answer: { ok: false, code: 'off' } });
  mockStartup = {};
  update();
  expect(screen.getByRole('status')).toHaveTextContent('Shared records are disabled.');
  expect(list).not.toHaveBeenCalled();
});

it('reviews actual values, accepts only one proposal and retries the same submission', async () => {
  save.mockRejectedValueOnce(new Error('sensitive failure details'));
  show();
  await allow();
  expect((await ask('add_record', { id: 'invalid' })).answer.ok).toBe(false);
  const answer = request('add_record', values);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(await ask('add_record', { shipment: 'Second' })).toMatchObject({
    answer: { ok: false, code: 'busy' },
  });
  await userEvent.click(button('Review change'));
  const review = screen.getByRole('dialog', { name: 'Add a shared record?' });
  expect(review).toHaveTextContent('West 42');
  expect(review).toHaveTextContent('quantity');
  expect(review).toHaveTextContent(/Everyone with access/);
  expect(save).not.toHaveBeenCalled();
  await userEvent.click(button('Save'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not confirm the save');
  expect(review).not.toHaveTextContent('sensitive failure details');
  list.mockResolvedValue(existing);
  await userEvent.click(button('Save'));
  await screen.findByText('Shared records (1)');
  expect((await answer()).answer.ok).toBe(true);
  expect(save).toHaveBeenCalledTimes(2);
  expect(save.mock.calls[1]).toEqual(save.mock.calls[0]);
  expect(save).toHaveBeenCalledWith('shipping', 3, 'ana', {
    action: 'add',
    id: expect.any(String),
    values,
  });
  expect(list).toHaveBeenLastCalledWith('shipping', 3, 'ana', 'empty', expect.any(AbortSignal));
});

it('lets a contributor add only and ends a proposal on cancel or navigation', async () => {
  list.mockResolvedValue(existing);
  show();
  await allow(1);
  const { id, revision } = row;
  expect((await ask('replace_record', { id, revision, ...values })).answer.ok).toBe(false);
  expect((await ask('remove_record', { id, revision })).answer.ok).toBe(false);
  const answer = request('add_record', values);
  await userEvent.click(button('Review change'));
  await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
  expect(await answer()).toMatchObject({ answer: { code: 'declined' } });
  const controller = new AbortController();
  const next = request('add_record', values, controller.signal);
  act(() => controller.abort());
  expect(await next()).toMatchObject({ answer: { code: 'declined' } });
  expect(screen.queryByRole('button', { name: 'Review change' })).toBeNull();
  expect(save).not.toHaveBeenCalled();
});

it('keeps a rate-limited change available for retry', async () => {
  const config = { headers: new AxiosHeaders() };
  save.mockRejectedValueOnce(
    new AxiosError('failed', undefined, config, undefined, {
      config,
      data: { error: { code: 'too_many_record_changes' } },
      status: 429,
      headers: {},
      statusText: 'Too Many Requests',
    }),
  );
  show();
  await allow();
  const answer = request('add_record', values);
  await userEvent.click(button('Review change'));
  await userEvent.click(button('Save'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Wait a minute');
  expect(screen.getByRole('dialog')).toHaveTextContent('West 42');
  await userEvent.click(button('Save'));
  await screen.findByText('Shared records (0)');
  expect((await answer()).answer.ok).toBe(true);
  expect(save.mock.calls[1]).toEqual(save.mock.calls[0]);
});

it('displays both versions and stops a stale replacement while review is open', async () => {
  list.mockResolvedValue({ ...existing, canEdit: true });
  show();
  await allow(1);
  const { id, revision } = row;
  expect((await ask('remove_record', { id, revision: v4() })).answer.ok).toBe(false);
  const answer = request('replace_record', { id, revision, shipment: 'East 71' });
  await userEvent.click(button('Review change'));
  const dialog = screen.getByRole('dialog');
  expect(dialog).toHaveTextContent('West 42');
  expect(dialog).toHaveTextContent('East 71');
  list.mockResolvedValue({ ...empty, revision: 'two', canEdit: true });
  await act(async () => client.invalidateQueries([QueryKeys.artifactRecords]));
  expect(await screen.findByRole('alert')).toHaveTextContent(/changed while you were editing/);
  expect(button('Save')).toBeDisabled();
  await userEvent.keyboard('{Escape}');
  expect((await answer()).answer.ok).toBe(false);
  expect(save).not.toHaveBeenCalled();
});

it('updates permissions even with no row changes and closes on revocation', async () => {
  list.mockResolvedValue(existing);
  show();
  await allow(1);
  const answer = request('add_record', values);
  await userEvent.click(button('Review change'));
  list.mockResolvedValue({ revision: 'one', canAdd: false, canEdit: false });
  await act(async () => client.invalidateQueries([QueryKeys.artifactRecords]));
  expect(await screen.findByRole('alert')).toHaveTextContent('Your access has changed');
  expect(button('Save')).toBeDisabled();
  await userEvent.keyboard('{Escape}');
  expect((await answer()).answer.ok).toBe(false);
  expect(await ask('records')).toMatchObject({
    answer: { result: { structuredContent: { rows: [row], canAdd: false } } },
  });
  expect((await ask('add_record', values)).answer.ok).toBe(false);
  const config = { headers: new AxiosHeaders() };
  list.mockRejectedValue(
    new AxiosError('failed', undefined, config, undefined, {
      config,
      data: {},
      status: 403,
      headers: {},
      statusText: 'Forbidden',
    }),
  );
  await act(async () => client.invalidateQueries([QueryKeys.artifactRecords]));
  await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  expect((await ask('records')).answer.ok).toBe(false);
  expect(save).not.toHaveBeenCalled();
});

it('recovers after an interrupted read, then unloads the app if the account changes', async () => {
  list.mockRejectedValueOnce(new Error('connection lost'));
  const update = show();
  await userEvent.click(button('Show records'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not refresh shared records');
  expect((await ask('records')).answer.ok).toBe(false);
  await userEvent.click(button('Retry'));
  await screen.findByText('Shared records (0)');
  mockUser = 'ben';
  update();
  expect(reload).toHaveBeenCalledTimes(1);
  expect((await ask('records')).answer.ok).toBe(false);
  expect(list).toHaveBeenCalledTimes(2);
});
