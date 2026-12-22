import userEvent from '@testing-library/user-event';
import { EModelEndpoint } from 'librechat-data-provider';
import { render, screen, waitFor } from 'test/layout-test-utils';
import SetKeyDialog from '../SetKeyDialog';

const mockSave = jest.fn();
let mockKey: { expiresAt: string | null } | undefined;

jest.mock('librechat-data-provider/react-query', () => ({
  ...jest.requireActual('librechat-data-provider/react-query'),
  useUserKeyQuery: () => ({ data: mockKey }),
  useUpdateUserKeysMutation: () => ({ mutateAsync: mockSave, isLoading: false }),
}));

const renderDialog = () =>
  render(<SetKeyDialog open onOpenChange={jest.fn()} endpoint={EModelEndpoint.openAI} />);

beforeEach(() => {
  mockKey = undefined;
  mockSave.mockReset().mockResolvedValue({});
});

it.each([
  ['while loading', undefined, false],
  ['without a key', { expiresAt: null }, false],
  ['with a key', { expiresAt: 'never' }, true],
])('shows the saved key and Revoke only when there is one: %s', (_state, key, saved) => {
  mockKey = key;
  renderDialog();
  expect(screen.queryByText(/current key/i) != null).toBe(saved);
  expect(screen.queryByRole('button', { name: 'Revoke' }) != null).toBe(saved);
});

it('names a missing value at its field and clears it on typing', async () => {
  renderDialog();
  const input = screen.getByLabelText('OpenAI API Key');

  await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
  await waitFor(() => expect(input).toHaveFocus());
  expect(input).toBeInvalid();
  expect(input).toHaveAccessibleDescription('OpenAI API Key is required');
  expect(mockSave).not.toHaveBeenCalled();

  await userEvent.type(input, 'demo-key');
  await waitFor(() => expect(input).toBeValid());
  expect(input).not.toHaveAccessibleDescription();

  await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
  await waitFor(() =>
    expect(mockSave).toHaveBeenCalledWith(
      expect.objectContaining({ value: JSON.stringify({ apiKey: 'demo-key', baseURL: '' }) }),
    ),
  );
});
