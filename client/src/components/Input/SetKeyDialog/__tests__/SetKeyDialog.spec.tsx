import axios from 'axios';
import userEvent from '@testing-library/user-event';
import { EModelEndpoint } from 'librechat-data-provider';
import { act, render, screen, waitFor } from 'test/layout-test-utils';
import SetKeyDialog from '../SetKeyDialog';

const KEY_URL = '/api/keys?name=openAI';
let reads: Array<(expiresAt: string | null) => void>;
let save: jest.SpyInstance;

/** Holds every read of the saved key until the test answers it. */
beforeEach(() => {
  reads = [];
  jest.spyOn(axios, 'get').mockImplementation((url) =>
    url === KEY_URL
      ? new Promise((resolve) => {
          reads.push((expiresAt) => resolve({ data: { expiresAt } }));
        })
      : Promise.resolve({ data: {} }),
  );
  save = jest.spyOn(axios, 'put').mockResolvedValue({ data: undefined });
});

afterEach(() => {
  jest.restoreAllMocks();
});

const renderDialog = (endpoint: EModelEndpoint) =>
  render(<SetKeyDialog open onOpenChange={jest.fn()} endpoint={endpoint} />);

const expectSavedKey = (saved: boolean) => {
  expect(screen.queryByText(/current key/i) != null).toBe(saved);
  expect(screen.queryByRole('button', { name: 'Revoke' }) != null).toBe(saved);
};

it('shows the key status and Revoke only once a key is saved', async () => {
  renderDialog(EModelEndpoint.openAI);
  await waitFor(() => expect(reads).toHaveLength(1));
  expectSavedKey(false);

  await act(async () => reads[0](null));
  expectSavedKey(false);

  await userEvent.type(screen.getByLabelText('OpenAI API Key'), 'demo-key');
  await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
  await waitFor(() => expect(reads).toHaveLength(2));
  expect(JSON.parse(String(save.mock.calls[0][1])).value).toBe(
    JSON.stringify({ apiKey: 'demo-key', baseURL: '' }),
  );
  await act(async () => reads[1]('never'));
  await waitFor(() => expectSavedKey(true));
});

it('names a missing value at its field and clears it on typing', async () => {
  renderDialog(EModelEndpoint.azureOpenAI);
  const input = screen.getByLabelText('Azure OpenAI API Key');

  await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
  await waitFor(() => expect(input).toHaveFocus());
  expect(input).toBeInvalid();
  expect(input).toHaveAccessibleDescription('Azure OpenAI API Key is required');
  expect(save).not.toHaveBeenCalled();

  await userEvent.type(input, 'demo-key');
  await waitFor(() => expect(input).toBeValid());
  expect(input).not.toHaveAccessibleDescription();
});
