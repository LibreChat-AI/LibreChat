import axios from 'axios';
import userEvent from '@testing-library/user-event';
import type { ArchiveFileKey } from 'librechat-data-provider';
import { fireEvent, render, screen, waitFor, within } from 'test/layout-test-utils';
import ProviderKeys from '../ProviderKeys';

let mockArchiveFileKeys: ArchiveFileKey[] | undefined;
const mockShowToast = jest.fn();

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockShowToast }),
}));

jest.mock('~/data-provider', () => ({
  ...jest.requireActual('~/data-provider'),
  useGetEndpointsQuery: () => ({ data: undefined }),
  useGetStartupConfig: () => ({ data: { archiveFileKeys: mockArchiveFileKeys } }),
}));

jest.mock('../useProviderKeys', () => () => []);

describe('ProviderKeys', () => {
  afterEach(() => {
    mockArchiveFileKeys = undefined;
    mockShowToast.mockClear();
  });

  it('keeps help hidden until its trigger receives focus', async () => {
    render(<ProviderKeys />);

    await userEvent.click(screen.getByRole('button', { name: 'Provider API keys' }));

    const dialog = screen.getByRole('dialog');
    const helpText = 'Manage API keys for endpoints configured to use a user-provided key.';
    const helpTrigger = screen.getByLabelText(helpText);

    await waitFor(() => expect(dialog).toHaveFocus());
    expect(screen.queryByText(helpText)).not.toBeInTheDocument();

    fireEvent.focus(helpTrigger);
    expect(await screen.findByText(helpText)).toBeVisible();
  });

  it('renews an archive key without a generation endpoint and waits for the save', async () => {
    mockArchiveFileKeys = [{ name: 'azureAssistants', userProvideURL: true }];
    const keyStatus = jest.spyOn(axios, 'get').mockResolvedValue({ data: { expiresAt: null } });
    const save = jest
      .spyOn(axios, 'put')
      .mockRejectedValueOnce(new Error('fixture save failed'))
      .mockResolvedValue({ data: undefined });
    const user = userEvent.setup();
    render(<ProviderKeys />);

    await user.click(screen.getByRole('button', { name: 'Provider API keys' }));
    expect(screen.getByText('Azure OpenAI archived files')).toBeVisible();
    expect(await screen.findByText('No key set')).toBeVisible();
    expect(keyStatus.mock.calls.map(([url]) => url)).toContain('/api/keys?name=azureAssistants');
    const button = screen.getByRole('button', { name: /set.*key/i });
    await user.click(button);
    const dialog = screen.getByRole('dialog', { name: /Azure OpenAI archived files/ });
    await user.hover(within(dialog).getByRole('button', { name: 'More info' }));
    expect(await screen.findByText(/does not enable chat generation/)).toBeVisible();
    await user.type(within(dialog).getByLabelText('API Key'), 'fixture-key');
    const submit = within(dialog).getByRole('button', { name: 'Save' });
    await user.click(submit);
    expect(save).not.toHaveBeenCalled();
    await user.type(within(dialog).getByLabelText('API base URL'), 'https://archive.test/openai');
    await user.click(submit);
    await waitFor(() =>
      expect(mockShowToast).toHaveBeenLastCalledWith(
        expect.objectContaining({ message: expect.stringMatching(/error|failed/i) }),
      ),
    );
    expect(dialog).toBeVisible();
    const [route, body] = save.mock.calls[0];
    expect(route).toBe('/api/keys');
    expect(JSON.parse(String(body))).toEqual({
      name: 'azureAssistants',
      value: JSON.stringify({ apiKey: 'fixture-key', baseURL: 'https://archive.test/openai' }),
      expiresAt: expect.any(String),
    });

    await user.click(submit);
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(save).toHaveBeenCalledTimes(2);
    expect(mockShowToast).toHaveBeenLastCalledWith(
      expect.objectContaining({ message: 'API key saved successfully' }),
    );
  });
});
