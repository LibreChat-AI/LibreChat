import userEvent from '@testing-library/user-event';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import LangfuseConnection from '../LangfuseConnection';

const mockGet = jest.fn();
const mockGetStartupConfig = jest.fn();
const mockUpdate = jest.fn();
const mockTest = jest.fn();
const mockUpdatePromptSync = jest.fn();
const mockSyncPrompts = jest.fn();
const mockRefetch = jest.fn();
const mockShowToast = jest.fn();
// Mutable so a test can simulate an in-flight mutation; `jest.mock` factories may only
// reference identifiers whose name starts with `mock`.
let mockUpdateIsLoading = false;
let mockPromptSyncIsLoading = false;
let mockSyncIsLoading = false;
let mockTestIsLoading = false;
const destinationLabels = {
  eu: 'eu - https://cloud.langfuse.com',
  us: 'us - https://us.cloud.langfuse.com',
};

function axiosError(outerStatus: number, data: { code: string; status?: number }) {
  return { isAxiosError: true, response: { status: outerStatus, data } };
}

async function selectDestination(destination: keyof typeof destinationLabels) {
  await userEvent.click(screen.getByTestId('langfuse-destination'));
  await userEvent.click(screen.getByRole('option', { name: destinationLabels[destination] }));
}

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => mockGetStartupConfig(),
  useGetLangfuseConnectionQuery: () => mockGet(),
  useUpdateLangfuseConnectionMutation: () => ({
    mutate: mockUpdate,
    isLoading: mockUpdateIsLoading,
  }),
  useTestLangfuseConnectionMutation: () => ({ mutate: mockTest, isLoading: mockTestIsLoading }),
  useUpdateLangfusePromptSyncMutation: () => ({
    mutate: mockUpdatePromptSync,
    isLoading: mockPromptSyncIsLoading,
  }),
  useSyncLangfusePromptsMutation: () => ({
    mutate: mockSyncPrompts,
    isLoading: mockSyncIsLoading,
  }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key} ${JSON.stringify(vars)}` : key,
}));

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockShowToast }),
}));

// Covered on its own in LangfusePromptsDialog.spec.tsx; stubbed here so these tests do not
// depend on the dialog's own list/get hooks. A jest.fn stub (rather than a bare `() => null`)
// lets a test tell "unmounted" from "mounted but closed" by whether React called it at all.
const mockPromptsDialog = jest.fn((_props: Record<string, unknown>) => null);
jest.mock('../LangfusePromptsDialog', () => ({
  __esModule: true,
  default: (props: Record<string, unknown>) => mockPromptsDialog(props),
}));

beforeEach(() => {
  global.ResizeObserver = class MockedResizeObserver {
    observe = jest.fn();
    unobserve = jest.fn();
    disconnect = jest.fn();
  };
  mockGet.mockReset();
  mockGetStartupConfig.mockReset();
  mockUpdate.mockReset();
  mockTest.mockReset();
  mockUpdatePromptSync.mockReset();
  mockSyncPrompts.mockReset();
  mockRefetch.mockReset();
  mockShowToast.mockReset();
  mockPromptsDialog.mockClear();
  mockUpdateIsLoading = false;
  mockPromptSyncIsLoading = false;
  mockSyncIsLoading = false;
  mockTestIsLoading = false;
  mockTest.mockImplementation((_payload, options) => {
    options?.onSuccess?.({ success: true });
  });
  // Defaults to access so the many pre-existing tests that exercise the Sync button do not
  // each have to opt in; the dedicated capability tests below set this to false.
  mockGetStartupConfig.mockReturnValue({ data: { langfusePromptManageAccess: true } });
  mockGet.mockReturnValue({
    isLoading: false,
    isError: false,
    isFetching: false,
    refetch: mockRefetch,
    data: {
      configured: false,
      enabled: false,
      destinations: [
        { key: 'eu', baseUrl: 'https://cloud.langfuse.com' },
        { key: 'us', baseUrl: 'https://us.cloud.langfuse.com' },
      ],
      promptSync: { available: false, enabled: false },
    },
  });
});

describe('LangfuseConnection', () => {
  it('renders the connection form fields', () => {
    render(<LangfuseConnection />);
    expect(screen.getByTestId('langfuse-destination')).toHaveTextContent('com_ui_select');
    expect(screen.getByLabelText('com_ui_langfuse_public_key')).toHaveAttribute(
      'data-lpignore',
      'true',
    );
    expect(screen.getByLabelText('com_ui_langfuse_public_key')).toHaveAttribute(
      'data-1p-ignore',
      'true',
    );
    expect(screen.getByLabelText('com_ui_langfuse_public_key')).toHaveAttribute(
      'data-form-type',
      'other',
    );
    expect(screen.getByLabelText('com_ui_langfuse_public_key')).toHaveAttribute(
      'data-bwignore',
      'true',
    );
    expect(screen.getByLabelText(/com_ui_langfuse_secret_key/)).toHaveAttribute(
      'data-lpignore',
      'true',
    );
    expect(screen.getByLabelText(/com_ui_langfuse_secret_key/)).toHaveAttribute(
      'data-1p-ignore',
      'true',
    );
    expect(screen.getByLabelText(/com_ui_langfuse_secret_key/)).toHaveAttribute(
      'data-form-type',
      'other',
    );
    expect(screen.getByLabelText(/com_ui_langfuse_secret_key/)).toHaveAttribute(
      'data-bwignore',
      'true',
    );
    expect(screen.getByLabelText(/com_ui_langfuse_secret_key/)).toHaveAttribute(
      'autocomplete',
      'off',
    );
    expect(screen.getByLabelText(/com_ui_langfuse_secret_key/)).toHaveAttribute('type', 'password');
    expect(screen.getByRole('button', { name: 'Show secret' })).toBeInTheDocument();
    expect(screen.queryByText('com_ui_langfuse_test')).not.toBeInTheDocument();
    expect(screen.getByText('com_ui_langfuse_status_not_configured')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_cancel' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_save' })).toHaveClass('bg-surface-submit');
    expect(screen.queryByText('com_ui_langfuse_description')).not.toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'com_ui_langfuse_tracing' })).toBeDisabled();
    expect(mockTest).not.toHaveBeenCalled();
  });

  it('renders a loading state while the stored connection is loading', () => {
    mockGet.mockReturnValue({
      data: undefined,
      isLoading: true,
      isError: false,
      isFetching: true,
      refetch: mockRefetch,
    });

    render(<LangfuseConnection />);

    expect(screen.getByTestId('langfuse-connection-loading')).toBeVisible();
    expect(screen.getByText('com_ui_loading')).toBeInTheDocument();
    expect(screen.queryByText('com_ui_langfuse_status_not_configured')).not.toBeInTheDocument();
  });

  it('renders a retryable error when the stored connection cannot be loaded', async () => {
    mockGet.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      isFetching: false,
      refetch: mockRefetch,
    });

    render(<LangfuseConnection />);

    expect(screen.getByText('com_ui_langfuse_load_error')).toBeVisible();
    expect(screen.queryByText('com_ui_langfuse_status_not_configured')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(mockRefetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      credential: 'public key',
      editButton: 'com_ui_edit com_ui_langfuse_public_key',
      inputLabel: 'com_ui_langfuse_public_key',
      value: 'pk-lf-updated',
    },
    {
      credential: 'secret key',
      editButton: 'com_ui_edit com_ui_langfuse_secret_key',
      inputLabel: 'com_ui_langfuse_secret_key',
      value: 'sk-lf-updated',
    },
  ])(
    'keeps edited $credential unverified when an earlier automatic test completes',
    async ({ editButton, inputLabel, value }) => {
      let completeTest: ((result: { success: boolean }) => void) | undefined;
      mockTest.mockImplementation((_payload, options) => {
        completeTest = options?.onSuccess;
      });
      mockGet.mockReturnValue({
        data: {
          configured: true,
          enabled: true,
          destinations: [{ key: 'eu', baseUrl: 'https://cloud.langfuse.com' }],
          destination: 'eu',
          publicKey: 'pk-lf-original',
          secretKeyPreview: 'sk-lf-...inal',
        },
      });

      render(<LangfuseConnection />);
      await waitFor(() => expect(mockTest).toHaveBeenCalledTimes(1));
      await userEvent.click(screen.getByRole('button', { name: editButton }));
      fireEvent.change(screen.getByLabelText(inputLabel), { target: { value } });

      expect(screen.getByText('com_ui_langfuse_status_not_verified')).toBeVisible();
      act(() => completeTest?.({ success: true }));
      expect(screen.getByText('com_ui_langfuse_status_not_verified')).toBeVisible();
      expect(screen.queryByText('com_ui_langfuse_status_connected')).not.toBeInTheDocument();
    },
  );

  it('prefills stored values, tests on load, and keeps destination editable', async () => {
    mockGet.mockReturnValue({
      data: {
        configured: true,
        enabled: true,
        destinations: [
          { key: 'eu', baseUrl: 'https://cloud.langfuse.com' },
          { key: 'us', baseUrl: 'https://us.cloud.langfuse.com' },
        ],
        destination: 'us',
        publicKey: 'pk-lf-12345678-515f',
        secretKeyPreview: 'sk-lf-...515f',
      },
    });
    render(<LangfuseConnection />);

    expect(screen.getByTestId('langfuse-destination')).toHaveTextContent(destinationLabels.us);
    expect(screen.queryByLabelText('com_ui_langfuse_public_key')).not.toBeInTheDocument();
    expect(screen.getByDisplayValue('pk-lf-...515f')).toBeInTheDocument();
    expect(screen.queryByLabelText('com_ui_langfuse_secret_key')).not.toBeInTheDocument();
    expect(screen.getByDisplayValue('sk-lf-...515f')).toBeInTheDocument();
    expect(screen.queryByText('com_ui_save')).not.toBeInTheDocument();
    expect(screen.getByTestId('langfuse-destination')).toBeEnabled();
    expect(screen.getByRole('switch', { name: 'com_ui_langfuse_tracing' })).toBeEnabled();
    await waitFor(() => expect(mockTest).toHaveBeenCalledTimes(1));
    expect(mockTest.mock.calls[0][0]).toEqual({
      destination: 'us',
      publicKey: 'pk-lf-12345678-515f',
    });
    expect(screen.getByText('com_ui_langfuse_status_connected')).toBeInTheDocument();
  });

  it('shows a failed saved-connection status when the load-time test fails', async () => {
    mockTest.mockImplementation((_payload, options) => {
      options?.onSuccess?.({ success: false, errorCode: 'invalid_credentials' });
    });
    mockGet.mockReturnValue({
      data: {
        configured: true,
        enabled: true,
        destinations: [{ key: 'eu', baseUrl: 'https://cloud.langfuse.com' }],
        destination: 'eu',
        publicKey: 'pk-lf-1',
        secretKeyPreview: 'sk-lf-...515f',
      },
    });

    render(<LangfuseConnection />);

    await waitFor(() =>
      expect(screen.getByText('com_ui_langfuse_status_failed')).toBeInTheDocument(),
    );
  });

  it('saves the typed secret key without a duplicate preflight test', async () => {
    render(<LangfuseConnection />);
    await selectDestination('us');
    fireEvent.change(screen.getByLabelText('com_ui_langfuse_public_key'), {
      target: { value: 'pk-lf-1' },
    });
    fireEvent.change(screen.getByLabelText(/com_ui_langfuse_secret_key/), {
      target: { value: 'sk-lf-secret' },
    });

    await userEvent.click(screen.getByText('com_ui_save'));

    expect(mockTest).not.toHaveBeenCalled();
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdate.mock.calls[0][0]).toEqual({
      enabled: true,
      destination: 'us',
      publicKey: 'pk-lf-1',
      secretKey: 'sk-lf-secret',
    });
  });

  it('checks the saved connection and keeps its masked secret when verification fails', async () => {
    let finish: ((result: { success: boolean }) => void) | undefined;
    mockTest.mockImplementation((_payload, options) => {
      finish = options.onSuccess;
    });
    mockUpdate.mockImplementation((_payload, options) => {
      options?.onSuccess?.({
        configured: true,
        enabled: true,
        destinations: [
          { key: 'eu', baseUrl: 'https://cloud.langfuse.com' },
          { key: 'us', baseUrl: 'https://us.cloud.langfuse.com' },
        ],
        destination: 'us',
        publicKey: 'pk-lf-1',
        secretKeyPreview: 'sk-lf-...cret',
      });
    });

    render(<LangfuseConnection />);
    await selectDestination('us');
    fireEvent.change(screen.getByLabelText('com_ui_langfuse_public_key'), {
      target: { value: 'pk-lf-1' },
    });
    fireEvent.change(screen.getByLabelText(/com_ui_langfuse_secret_key/), {
      target: { value: 'sk-lf-secret' },
    });

    await userEvent.click(screen.getByText('com_ui_save'));

    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('com_ui_langfuse_status_checking');
    expect(mockTest).toHaveBeenCalledWith(
      { destination: 'us', publicKey: 'pk-lf-1' },
      expect.anything(),
    );
    act(() => finish?.({ success: false }));
    expect(status).toHaveTextContent('com_ui_langfuse_status_failed');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('com_ui_langfuse_secret_key')).not.toBeInTheDocument();
    expect(screen.getByDisplayValue('sk-lf-...cret')).toBeInTheDocument();
  });

  it('requires secret re-entry before saving a destination change', async () => {
    mockGet.mockReturnValue({
      data: {
        configured: true,
        enabled: true,
        destinations: [
          { key: 'eu', baseUrl: 'https://cloud.langfuse.com' },
          { key: 'us', baseUrl: 'https://us.cloud.langfuse.com' },
        ],
        destination: 'eu',
        publicKey: 'pk-lf-1',
        secretKeyPreview: 'sk-lf-...515f',
      },
    });
    render(<LangfuseConnection />);
    await waitFor(() => expect(mockTest).toHaveBeenCalledTimes(1));
    mockTest.mockClear();

    await selectDestination('us');

    expect(mockTest).not.toHaveBeenCalled();
    expect(screen.getByLabelText(/com_ui_langfuse_secret_key/)).toBeVisible();
    expect(screen.getByText('com_ui_langfuse_status_not_verified')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_save' })).toBeDisabled();

    fireEvent.change(screen.getByLabelText(/com_ui_langfuse_secret_key/), {
      target: { value: 'sk-lf-replacement' },
    });
    await userEvent.click(screen.getByText('com_ui_save'));

    expect(mockTest).not.toHaveBeenCalled();
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdate.mock.calls[0][0]).toMatchObject({
      destination: 'us',
      publicKey: 'pk-lf-1',
      secretKey: 'sk-lf-replacement',
    });
  });

  it('opens each configured key independently when its masked value is clicked', async () => {
    mockGet.mockReturnValue({
      data: {
        configured: true,
        enabled: true,
        destinations: [{ key: 'eu', baseUrl: 'https://cloud.langfuse.com' }],
        destination: 'eu',
        publicKey: 'pk-lf-1',
        secretKeyPreview: 'sk-lf-...515f',
      },
    });
    render(<LangfuseConnection />);
    await waitFor(() => expect(mockTest).toHaveBeenCalledTimes(1));
    mockTest.mockClear();

    expect(screen.queryByLabelText('com_ui_langfuse_secret_key')).not.toBeInTheDocument();

    await userEvent.click(
      screen.getByRole('button', {
        name: 'com_ui_edit com_ui_langfuse_public_key',
      }),
    );

    expect(screen.queryByRole('button', { name: 'com_ui_cancel' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_save' })).toBeVisible();
    expect(screen.getByRole('switch', { name: 'com_ui_langfuse_tracing' })).toBeDisabled();
    expect(screen.getByLabelText('com_ui_langfuse_public_key')).toHaveValue('pk-lf-1');
    expect(screen.getByLabelText('com_ui_langfuse_public_key')).toHaveFocus();
    expect(
      screen.queryByLabelText(/com_ui_langfuse_secret_key/, { selector: 'input[type=password]' }),
    ).not.toBeInTheDocument();

    await userEvent.click(
      screen.getByRole('button', {
        name: 'com_ui_edit com_ui_langfuse_secret_key',
      }),
    );

    const secretKeyInput = screen.getByLabelText(/com_ui_langfuse_secret_key/);
    expect(secretKeyInput).toHaveValue('');
    expect(secretKeyInput).toHaveClass('w-full');
    expect(secretKeyInput).toHaveFocus();
    fireEvent.change(secretKeyInput, {
      target: { value: 'sk-lf-replacement' },
    });
    await userEvent.click(screen.getByText('com_ui_save'));

    expect(mockTest).not.toHaveBeenCalled();
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdate.mock.calls[0][0]).toMatchObject({
      destination: 'eu',
      publicKey: 'pk-lf-1',
      secretKey: 'sk-lf-replacement',
    });
  });

  it('preserves a disabled connection when saving edited credentials', async () => {
    mockGet.mockReturnValue({
      data: {
        configured: true,
        enabled: false,
        destinations: [{ key: 'eu', baseUrl: 'https://cloud.langfuse.com' }],
        destination: 'eu',
        publicKey: 'pk-lf-1',
        secretKeyPreview: 'sk-lf-...515f',
      },
    });
    render(<LangfuseConnection />);
    await waitFor(() => expect(mockTest).toHaveBeenCalledTimes(1));

    await userEvent.click(
      screen.getByRole('button', {
        name: 'com_ui_edit com_ui_langfuse_public_key',
      }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_save' }));

    expect(mockUpdate).toHaveBeenCalledWith(
      {
        enabled: false,
        destination: 'eu',
        publicKey: 'pk-lf-1',
      },
      expect.any(Object),
    );
  });

  it('shows a save failure when mandatory server verification rejects the connection', async () => {
    mockUpdate.mockImplementation((_payload, options) => {
      options?.onError?.();
    });
    render(<LangfuseConnection />);
    await selectDestination('us');
    fireEvent.change(screen.getByLabelText('com_ui_langfuse_public_key'), {
      target: { value: 'pk-lf-1' },
    });
    fireEvent.change(screen.getByLabelText(/com_ui_langfuse_secret_key/), {
      target: { value: 'sk-lf-secret' },
    });

    await userEvent.click(screen.getByText('com_ui_save'));

    expect(mockTest).not.toHaveBeenCalled();
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(screen.getByText('com_ui_langfuse_status_failed')).toBeVisible();
  });

  it('replaces a connected status with a failure when an edited public key is rejected', async () => {
    mockGet.mockReturnValue({
      data: {
        configured: true,
        enabled: true,
        destinations: [{ key: 'eu', baseUrl: 'https://cloud.langfuse.com' }],
        destination: 'eu',
        publicKey: 'pk-lf-valid',
        secretKeyPreview: 'sk-lf-...515f',
      },
    });
    render(<LangfuseConnection />);
    await waitFor(() => expect(screen.getByText('com_ui_langfuse_status_connected')).toBeVisible());
    mockTest.mockClear();
    mockUpdate.mockImplementation((_payload, options) => {
      options?.onError?.();
    });

    await userEvent.click(
      screen.getByRole('button', {
        name: 'com_ui_edit com_ui_langfuse_public_key',
      }),
    );
    fireEvent.change(screen.getByLabelText('com_ui_langfuse_public_key'), {
      target: { value: 'pk-lf-mangled' },
    });
    expect(screen.getByText('com_ui_langfuse_status_not_verified')).toBeVisible();
    fireEvent.change(screen.getByLabelText(/com_ui_langfuse_secret_key/), {
      target: { value: 'sk-lf-replacement' },
    });
    await userEvent.click(screen.getByText('com_ui_save'));

    expect(mockTest).not.toHaveBeenCalled();
    expect(mockUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        publicKey: 'pk-lf-mangled',
        secretKey: 'sk-lf-replacement',
      }),
      expect.any(Object),
    );
    expect(screen.getByText('com_ui_langfuse_status_failed')).toBeVisible();
  });

  const storedConnection = {
    data: {
      configured: true,
      enabled: true,
      destinations: [{ key: 'eu', baseUrl: 'https://cloud.langfuse.com' }],
      destination: 'eu',
      publicKey: 'pk-lf-1',
      secretKeyPreview: 'sk-lf-...515f',
    },
  };
  const toast = (message: string) => expect.objectContaining({ message, status: 'error' });

  it('says that a first save failed, keeps what was typed and saves on the next try', async () => {
    mockUpdate.mockImplementationOnce((_payload, options) => {
      options?.onError?.(axiosError(502, { code: 'unreachable' }));
    });
    mockUpdate.mockImplementation((_payload, options) => {
      options?.onSuccess?.(storedConnection.data);
    });
    render(<LangfuseConnection />);
    await selectDestination('us');
    fireEvent.change(screen.getByLabelText('com_ui_langfuse_public_key'), {
      target: { value: 'pk-lf-1' },
    });
    fireEvent.change(screen.getByLabelText(/com_ui_langfuse_secret_key/), {
      target: { value: 'sk-lf-secret' },
    });

    await userEvent.click(screen.getByText('com_ui_save'));

    expect(mockShowToast).toHaveBeenLastCalledWith(toast('com_ui_langfuse_save_error'));
    expect(screen.getByLabelText(/com_ui_langfuse_secret_key/)).toHaveValue('sk-lf-secret');

    await userEvent.click(screen.getByText('com_ui_save'));

    expect(mockShowToast).toHaveBeenLastCalledWith(
      expect.objectContaining({ message: 'com_ui_langfuse_saved' }),
    );
  });

  it.each([
    ['refused the keys', 400, 'com_ui_langfuse_save_error_kept'],
    ['denied the write', 403, 'com_ui_langfuse_save_error_kept'],
    ['could not reach Langfuse', 502, 'com_ui_langfuse_save_error_kept'],
    ['reported a conflicting change', 409, 'com_ui_langfuse_save_error'],
    ['gave no answer', undefined, 'com_ui_langfuse_save_error'],
  ])('says whether the saved connection stands when the server %s', async (_, status, message) => {
    mockGet.mockReturnValue(storedConnection);
    mockUpdate.mockImplementation((_payload, options) => {
      options?.onError?.(
        status == null ? { isAxiosError: true } : { isAxiosError: true, response: { status } },
      );
    });
    render(<LangfuseConnection />);

    await userEvent.click(screen.getByRole('switch', { name: 'com_ui_langfuse_tracing' }));

    expect(mockShowToast).toHaveBeenCalledWith(toast(message));
  });

  it('makes no claim when the server rejects a reactivation it had already written', async () => {
    mockGet.mockReturnValue(storedConnection);
    mockUpdate.mockImplementation((_payload, options) => {
      options?.onError?.({
        isAxiosError: true,
        response: { status: 400, data: { code: 'CONFIG_OVERRIDE_INVALID' } },
      });
    });
    render(<LangfuseConnection />);

    await userEvent.click(screen.getByRole('switch', { name: 'com_ui_langfuse_tracing' }));

    expect(mockShowToast).toHaveBeenCalledWith(toast('com_ui_langfuse_save_error'));
  });

  it('saves immediately without testing when disabling a configured connection', async () => {
    mockGet.mockReturnValue({
      data: {
        configured: true,
        enabled: true,
        destinations: [{ key: 'eu', baseUrl: 'https://cloud.langfuse.com' }],
        destination: 'eu',
        publicKey: 'pk-lf-1',
        secretKeyPreview: 'sk-lf-...515f',
      },
    });
    render(<LangfuseConnection />);
    await waitFor(() => expect(mockTest).toHaveBeenCalledTimes(1));
    mockTest.mockClear();
    mockUpdate.mockImplementation((_payload, options) => {
      options?.onSuccess?.({
        configured: true,
        enabled: false,
        destinations: [{ key: 'eu', baseUrl: 'https://cloud.langfuse.com' }],
        destination: 'eu',
        publicKey: 'pk-lf-1',
        secretKeyPreview: 'sk-lf-...515f',
        updatedAt: '2026-07-10T15:30:00.000Z',
      });
    });

    await userEvent.click(screen.getByRole('switch', { name: 'com_ui_langfuse_tracing' }));

    expect(mockTest).not.toHaveBeenCalled();
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdate.mock.calls[0][0]).toMatchObject({
      enabled: false,
      destination: 'eu',
      publicKey: 'pk-lf-1',
    });
    expect(screen.queryByText('com_ui_save')).not.toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'com_ui_langfuse_tracing' })).not.toBeChecked();
  });

  it('allows disabling a connection whose saved destination was removed', async () => {
    mockGet.mockReturnValue({
      data: {
        configured: true,
        enabled: true,
        destinations: [{ key: 'eu', baseUrl: 'https://cloud.langfuse.com' }],
        destination: 'removed-destination',
        publicKey: 'pk-lf-1',
        secretKeyPreview: 'sk-lf-...515f',
      },
    });

    render(<LangfuseConnection />);

    expect(screen.getByTestId('langfuse-destination')).toHaveTextContent(
      'removed-destination - com_ui_langfuse_destination_unavailable',
    );
    expect(screen.getByText('com_ui_langfuse_status_failed')).toBeVisible();
    expect(mockTest).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('switch', { name: 'com_ui_langfuse_tracing' }));

    expect(mockUpdate).toHaveBeenCalledWith(
      {
        enabled: false,
        destination: 'removed-destination',
        publicKey: 'pk-lf-1',
      },
      expect.any(Object),
    );
  });

  it('saves immediately without testing when enabling a configured connection', async () => {
    mockGet.mockReturnValue({
      data: {
        configured: true,
        enabled: false,
        destinations: [{ key: 'eu', baseUrl: 'https://cloud.langfuse.com' }],
        destination: 'eu',
        publicKey: 'pk-lf-1',
        secretKeyPreview: 'sk-lf-...515f',
      },
    });
    mockUpdate.mockImplementation((_payload, options) => {
      options?.onSuccess?.({
        configured: true,
        enabled: true,
        destinations: [{ key: 'eu', baseUrl: 'https://cloud.langfuse.com' }],
        destination: 'eu',
        publicKey: 'pk-lf-1',
        secretKeyPreview: 'sk-lf-...515f',
        updatedAt: '2026-07-10T15:31:00.000Z',
      });
    });
    render(<LangfuseConnection />);
    await waitFor(() => expect(mockTest).toHaveBeenCalledTimes(1));
    mockTest.mockClear();

    await userEvent.click(screen.getByRole('switch', { name: 'com_ui_langfuse_tracing' }));

    expect(mockTest).not.toHaveBeenCalled();
    expect(mockUpdate).toHaveBeenCalledWith(
      { enabled: true, destination: 'eu', publicKey: 'pk-lf-1' },
      expect.any(Object),
    );
    expect(screen.queryByText('com_ui_save')).not.toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'com_ui_langfuse_tracing' })).toBeEnabled();
  });

  it('hides the Langfuse prompts switch when prompt sync is not available', () => {
    render(<LangfuseConnection />);

    expect(
      screen.queryByRole('switch', { name: 'com_ui_langfuse_prompt_sync' }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'com_ui_langfuse_prompt_sync_open' }),
    ).not.toBeInTheDocument();
  });

  it('shows the Langfuse prompts switch when prompt sync is available', () => {
    mockGet.mockReturnValue({
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: mockRefetch,
      data: {
        configured: false,
        enabled: false,
        destinations: [],
        promptSync: { available: true, enabled: false },
      },
    });

    render(<LangfuseConnection />);

    expect(screen.getByRole('switch', { name: 'com_ui_langfuse_prompt_sync' })).toBeInTheDocument();
    expect(screen.getByText('com_ui_langfuse_prompt_sync')).toBeInTheDocument();
  });

  it('shows the sync button only when prompt sync is enabled', () => {
    mockGet.mockReturnValue({
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: mockRefetch,
      data: {
        configured: false,
        enabled: false,
        destinations: [],
        promptSync: { available: true, enabled: false },
      },
    });
    const { rerender } = render(<LangfuseConnection />);

    expect(
      screen.queryByRole('button', { name: 'com_ui_langfuse_prompt_sync_open' }),
    ).not.toBeInTheDocument();

    mockGet.mockReturnValue({
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: mockRefetch,
      data: {
        configured: false,
        enabled: false,
        destinations: [],
        promptSync: { available: true, enabled: true },
      },
    });
    rerender(<LangfuseConnection />);

    expect(
      screen.getByRole('button', { name: 'com_ui_langfuse_prompt_sync_open' }),
    ).toBeInTheDocument();
  });

  it('calls the prompt sync mutation with the next enabled value when the switch is toggled', async () => {
    mockGet.mockReturnValue({
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: mockRefetch,
      data: {
        configured: false,
        enabled: false,
        destinations: [],
        promptSync: { available: true, enabled: false },
      },
    });

    render(<LangfuseConnection />);
    await userEvent.click(screen.getByRole('switch', { name: 'com_ui_langfuse_prompt_sync' }));

    expect(mockUpdatePromptSync).toHaveBeenCalledWith({ enabled: true }, expect.any(Object));
  });

  it('keeps an unsaved public key edit when the prompt sync switch is toggled', async () => {
    mockUpdatePromptSync.mockImplementation((_payload, options) => {
      options?.onSuccess?.({
        configured: false,
        enabled: false,
        destinations: [],
        promptSync: { available: true, enabled: true },
      });
    });
    mockGet.mockReturnValue({
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: mockRefetch,
      data: {
        configured: false,
        enabled: false,
        destinations: [],
        promptSync: { available: true, enabled: false },
      },
    });

    render(<LangfuseConnection />);
    fireEvent.change(screen.getByLabelText('com_ui_langfuse_public_key'), {
      target: { value: 'pk-lf-unsaved' },
    });

    await userEvent.click(screen.getByRole('switch', { name: 'com_ui_langfuse_prompt_sync' }));

    expect(mockUpdatePromptSync).toHaveBeenCalledWith({ enabled: true }, expect.any(Object));
    expect(screen.getByLabelText('com_ui_langfuse_public_key')).toHaveValue('pk-lf-unsaved');
  });

  it('unmounts the Langfuse prompts dialog, dropping its submitted state, when prompt sync is turned off', async () => {
    mockGet.mockReturnValue({
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: mockRefetch,
      data: {
        configured: false,
        enabled: false,
        destinations: [],
        promptSync: { available: true, enabled: true },
      },
    });

    render(<LangfuseConnection />);

    // Mounted, closed by default.
    expect(mockPromptsDialog).toHaveBeenCalledWith(expect.objectContaining({ open: false }));

    // The admin opens it for a dry run, the way the bug was reported.
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_langfuse_prompt_sync_open' }));
    expect(mockPromptsDialog).toHaveBeenLastCalledWith(expect.objectContaining({ open: true }));

    // Turning the switch off resolves with the disabled status, the way the
    // real mutation's `onSuccess` would.
    mockUpdatePromptSync.mockImplementation((_payload, options) => {
      options?.onSuccess?.({
        configured: false,
        enabled: false,
        destinations: [],
        promptSync: { available: true, enabled: false },
      });
    });
    mockPromptsDialog.mockClear();
    await userEvent.click(screen.getByRole('switch', { name: 'com_ui_langfuse_prompt_sync' }));

    // Unmounted entirely — not merely passed `open={false}` — so its submitted
    // list/get state (and any in-flight query) is gone rather than just hidden.
    expect(mockPromptsDialog).not.toHaveBeenCalled();
    expect(
      screen.queryByRole('button', { name: 'com_ui_langfuse_prompt_sync_open' }),
    ).not.toBeInTheDocument();

    // Re-enabling must not pop the dialog back open from leftover `open` state.
    mockUpdatePromptSync.mockImplementation((_payload, options) => {
      options?.onSuccess?.({
        configured: false,
        enabled: false,
        destinations: [],
        promptSync: { available: true, enabled: true },
      });
    });
    await userEvent.click(screen.getByRole('switch', { name: 'com_ui_langfuse_prompt_sync' }));

    expect(mockPromptsDialog).toHaveBeenLastCalledWith(expect.objectContaining({ open: false }));
  });

  it('disables the prompt-sync switch while a connection save is in flight', () => {
    mockGet.mockReturnValue({
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: mockRefetch,
      data: {
        configured: false,
        enabled: false,
        destinations: [],
        promptSync: { available: true, enabled: false },
      },
    });
    mockUpdateIsLoading = true;

    render(<LangfuseConnection />);

    expect(screen.getByRole('switch', { name: 'com_ui_langfuse_prompt_sync' })).toBeDisabled();
  });

  it('disables the Save control while the prompt-sync mutation is in flight', async () => {
    const { rerender } = render(<LangfuseConnection />);
    await selectDestination('us');
    fireEvent.change(screen.getByLabelText('com_ui_langfuse_public_key'), {
      target: { value: 'pk-lf-1' },
    });
    fireEvent.change(screen.getByLabelText(/com_ui_langfuse_secret_key/), {
      target: { value: 'sk-lf-secret' },
    });
    expect(screen.getByRole('button', { name: 'com_ui_save' })).toBeEnabled();

    mockPromptSyncIsLoading = true;
    rerender(<LangfuseConnection />);

    expect(screen.getByRole('button', { name: 'com_ui_save' })).toBeDisabled();
  });

  it('disables the Enable/Disable control while the prompt-sync mutation is in flight', () => {
    mockGet.mockReturnValue({
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: mockRefetch,
      data: {
        configured: true,
        enabled: false,
        destinations: [{ key: 'eu', baseUrl: 'https://cloud.langfuse.com' }],
        destination: 'eu',
        publicKey: 'pk-lf-1',
        secretKeyPreview: 'sk-lf-...515f',
      },
    });
    mockPromptSyncIsLoading = true;

    render(<LangfuseConnection />);

    expect(screen.getByRole('switch', { name: 'com_ui_langfuse_tracing' })).toBeDisabled();
  });

  function withPromptSyncEnabled() {
    mockGet.mockReturnValue({
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: mockRefetch,
      data: {
        configured: false,
        enabled: false,
        destinations: [],
        promptSync: { available: true, enabled: true },
      },
    });
  }

  it('hides the Sync prompts button when prompt sync is disabled', () => {
    mockGet.mockReturnValue({
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: mockRefetch,
      data: {
        configured: false,
        enabled: false,
        destinations: [],
        promptSync: { available: true, enabled: false },
      },
    });

    render(<LangfuseConnection />);

    expect(
      screen.queryByRole('button', { name: 'com_ui_langfuse_prompt_sync_run' }),
    ).not.toBeInTheDocument();
  });

  it('shows the Sync prompts button when prompt sync is enabled', () => {
    withPromptSyncEnabled();

    render(<LangfuseConnection />);

    expect(
      screen.getByRole('button', { name: 'com_ui_langfuse_prompt_sync_run' }),
    ).toBeInTheDocument();
  });

  it('hides the Sync prompts button for an admin without manage:prompts access', () => {
    mockGetStartupConfig.mockReturnValue({ data: { langfusePromptManageAccess: false } });
    withPromptSyncEnabled();

    render(<LangfuseConnection />);

    expect(
      screen.queryByRole('button', { name: 'com_ui_langfuse_prompt_sync_run' }),
    ).not.toBeInTheDocument();
    // The route behind this button does not require manage:prompts, so it stays available.
    expect(
      screen.getByRole('button', { name: 'com_ui_langfuse_prompt_sync_open' }),
    ).toBeInTheDocument();
  });

  it('calls the sync mutation when the Sync prompts button is clicked', async () => {
    withPromptSyncEnabled();

    render(<LangfuseConnection />);
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_langfuse_prompt_sync_run' }));

    expect(mockSyncPrompts).toHaveBeenCalledWith(undefined, expect.any(Object));
  });

  it('shows a success toast with the three counts after a sync completes', async () => {
    mockSyncPrompts.mockImplementation((_payload, options) => {
      options?.onSuccess?.({ created: 1, unchanged: 2, skipped: 3 });
    });
    withPromptSyncEnabled();

    render(<LangfuseConnection />);
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_langfuse_prompt_sync_run' }));

    expect(mockShowToast).toHaveBeenCalledWith({
      message: 'com_ui_langfuse_prompt_sync_result {"0":1,"1":2,"2":3}',
      status: 'success',
    });
  });

  it('shows a warning toast, not the success toast, when the sync stops at the page cap', async () => {
    mockSyncPrompts.mockImplementation((_payload, options) => {
      options?.onSuccess?.({ created: 1, unchanged: 2, skipped: 3, complete: false });
    });
    withPromptSyncEnabled();

    render(<LangfuseConnection />);
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_langfuse_prompt_sync_run' }));

    expect(mockShowToast).toHaveBeenCalledWith({
      message: 'com_ui_langfuse_prompt_sync_incomplete {"0":1,"1":2,"2":3}',
      status: 'warning',
    });
    expect(mockShowToast).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'success' }));
  });

  it('shows a mapped error toast for an already-running sync', async () => {
    mockSyncPrompts.mockImplementation((_payload, options) => {
      options?.onError?.(axiosError(409, { code: 'already_running' }));
    });
    withPromptSyncEnabled();

    render(<LangfuseConnection />);
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_langfuse_prompt_sync_run' }));

    expect(mockShowToast).toHaveBeenCalledWith({
      message: 'com_ui_langfuse_prompt_error_already_running',
      status: 'error',
    });
  });

  it('falls back to a generic error toast for an unmapped sync error code', async () => {
    mockSyncPrompts.mockImplementation((_payload, options) => {
      options?.onError?.(axiosError(500, { code: 'something_unexpected' }));
    });
    withPromptSyncEnabled();

    render(<LangfuseConnection />);
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_langfuse_prompt_sync_run' }));

    expect(mockShowToast).toHaveBeenCalledWith({
      message: 'com_ui_langfuse_prompt_error_fallback',
      status: 'error',
    });
  });

  it('disables the Sync prompts button and the switch while a sync is in flight, announcing the loading state', () => {
    withPromptSyncEnabled();
    mockSyncIsLoading = true;

    render(<LangfuseConnection />);

    // The accessible name tracks the visible label (no static aria-label pins it to the
    // idle text), so assistive tech hears the loading state too.
    expect(
      screen.getByRole('button', { name: 'com_ui_langfuse_prompt_sync_running' }),
    ).toBeDisabled();
    expect(
      screen.queryByRole('button', { name: 'com_ui_langfuse_prompt_sync_run' }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'com_ui_langfuse_prompt_sync' })).toBeDisabled();
  });

  it('disables the Save button and the destination and key inputs while a sync is in flight', async () => {
    const { rerender } = render(<LangfuseConnection />);
    await selectDestination('us');
    fireEvent.change(screen.getByLabelText('com_ui_langfuse_public_key'), {
      target: { value: 'pk-lf-1' },
    });
    fireEvent.change(screen.getByLabelText(/com_ui_langfuse_secret_key/), {
      target: { value: 'sk-lf-secret' },
    });
    expect(screen.getByRole('button', { name: 'com_ui_save' })).toBeEnabled();

    mockSyncIsLoading = true;
    rerender(<LangfuseConnection />);

    expect(screen.getByRole('button', { name: 'com_ui_save' })).toBeDisabled();
    expect(screen.getByTestId('langfuse-destination')).toBeDisabled();
    expect(screen.getByLabelText('com_ui_langfuse_public_key')).toBeDisabled();
    expect(screen.getByLabelText(/com_ui_langfuse_secret_key/)).toBeDisabled();
  });

  it('disables the Sync prompts and Preview prompts buttons while the connection test is running', () => {
    withPromptSyncEnabled();
    mockTestIsLoading = true;

    render(<LangfuseConnection />);

    expect(screen.getByRole('button', { name: 'com_ui_langfuse_prompt_sync_run' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'com_ui_langfuse_prompt_sync_open' })).toBeDisabled();
  });

  it('disables the Sync prompts and Preview prompts buttons while a connection save is in flight', () => {
    withPromptSyncEnabled();
    mockUpdateIsLoading = true;

    render(<LangfuseConnection />);

    expect(screen.getByRole('button', { name: 'com_ui_langfuse_prompt_sync_run' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'com_ui_langfuse_prompt_sync_open' })).toBeDisabled();
  });

  it('disables the Sync prompts and Preview prompts buttons while a prompt-sync setting save is in flight', () => {
    withPromptSyncEnabled();
    mockPromptSyncIsLoading = true;

    render(<LangfuseConnection />);

    expect(screen.getByRole('button', { name: 'com_ui_langfuse_prompt_sync_run' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'com_ui_langfuse_prompt_sync_open' })).toBeDisabled();
  });

  it('disables the Preview prompts button while a sync is running', () => {
    withPromptSyncEnabled();
    mockSyncIsLoading = true;

    render(<LangfuseConnection />);

    expect(screen.getByRole('button', { name: 'com_ui_langfuse_prompt_sync_open' })).toBeDisabled();
  });

  it('shows the forbidden copy in the toast when the sync mutation rejects with a 403', async () => {
    mockSyncPrompts.mockImplementation((_payload, options) => {
      options?.onError?.(axiosError(403, { code: 'unauthorized' }));
    });
    withPromptSyncEnabled();

    render(<LangfuseConnection />);
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_langfuse_prompt_sync_run' }));

    expect(mockShowToast).toHaveBeenCalledWith({
      message: 'com_ui_langfuse_prompt_error_forbidden',
      status: 'error',
    });
  });
});

describe('prompt-only Langfuse settings', () => {
  it('can toggle prompts and open the dialog without showing or testing the stored trace connection', async () => {
    const data = {
      ...mockGet().data,
      connectionAvailable: false,
      configured: true,
      enabled: true,
      destination: 'eu',
      publicKey: 'pk-stored',
      secretKeyPreview: 'sk-...stored',
      promptSync: { available: true, enabled: false },
    };
    mockGet.mockReturnValue({ ...mockGet(), data });
    mockUpdatePromptSync.mockImplementation(({ enabled }, options) => {
      options.onSuccess({ ...data, promptSync: { available: true, enabled } });
    });
    render(<LangfuseConnection />);

    expect(screen.queryByTestId('langfuse-destination')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('com_ui_langfuse_public_key')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('com_ui_langfuse_secret_key')).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_save' })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('switch', { name: 'com_ui_langfuse_tracing' }),
    ).not.toBeInTheDocument();
    expect(mockTest).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('switch', { name: 'com_ui_langfuse_prompt_sync' }));
    expect(mockUpdatePromptSync).toHaveBeenCalledWith({ enabled: true }, expect.any(Object));
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_langfuse_prompt_sync_open' }));
    expect(mockPromptsDialog).toHaveBeenLastCalledWith(expect.objectContaining({ open: true }));
    expect(mockTest).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });
});
