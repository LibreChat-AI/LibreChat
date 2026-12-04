import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import CodeEnvironments from '../CodeEnvironments';

const mockMutate = jest.fn();
const mockShowToast = jest.fn();
let mockPairMutation = { mutate: jest.fn(), isLoading: false };
let mockDeleteMutation = { mutate: jest.fn(), isLoading: false };
let mockEnvironmentsData: {
  controlPlanes: Array<{ id: string; name: string }>;
  environments: Array<{
    resourceId: string;
    id: string;
    name: string;
    type: string;
    canDelete: boolean;
  }>;
};
let mockStatusQuery: {
  isLoading: boolean;
  isError: boolean;
  data?: {
    environmentId: string;
    status: 'offline' | 'starting' | 'ready';
    sandboxProfile?: string;
    runtimes?: string[];
  };
};

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockShowToast }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('~/data-provider', () => ({
  useCodeEnvironmentsQuery: () => ({
    isLoading: false,
    isError: false,
    data: mockEnvironmentsData,
  }),
  useCodeEnvironmentStatusQuery: () => mockStatusQuery,
  usePairCodeEnvironmentMutation: () => mockPairMutation,
  useDeleteCodeEnvironmentMutation: () => mockDeleteMutation,
  useUpdateCodeEnvironmentSettingsMutation: () => ({ mutate: mockMutate, isLoading: false }),
}));

describe('CodeEnvironments status', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockStatusQuery = { isLoading: true, isError: false };
    mockPairMutation = { mutate: jest.fn(), isLoading: false };
    mockDeleteMutation = { mutate: jest.fn(), isLoading: false };
    mockEnvironmentsData = {
      controlPlanes: [],
      environments: [
        {
          resourceId: 'resource-1',
          id: 'personal-vm',
          name: 'Personal VM',
          type: 'attached',
          canDelete: false,
        },
      ],
    };
  });

  test('shows status discovery while the worker is being checked', () => {
    render(<CodeEnvironments />);

    expect(screen.getByText('com_ui_code_environment_status_checking')).toBeInTheDocument();
  });

  test('shows ready sandbox and runtime metadata', () => {
    mockStatusQuery = {
      isLoading: false,
      isError: false,
      data: {
        environmentId: 'personal-vm',
        status: 'ready',
        sandboxProfile: 'native-srt',
        runtimes: ['bash'],
      },
    };

    render(<CodeEnvironments />);

    expect(screen.getByText('com_ui_code_environment_status_ready')).toBeInTheDocument();
    expect(screen.getByText('native-srt · bash')).toBeInTheDocument();
  });

  test('distinguishes status transport failure from an offline worker', () => {
    mockStatusQuery = { isLoading: false, isError: true };
    const { rerender } = render(<CodeEnvironments />);
    expect(screen.getByText('com_ui_code_environment_status_unavailable')).toBeInTheDocument();

    mockStatusQuery = {
      isLoading: false,
      isError: false,
      data: { environmentId: 'personal-vm', status: 'offline' },
    };
    rerender(<CodeEnvironments />);
    expect(screen.getByText('com_ui_code_environment_status_offline')).toBeInTheDocument();
  });

  test('preserves Pair button label, busy state, and input value across pending, failure, and retry', () => {
    mockEnvironmentsData = {
      controlPlanes: [{ id: 'plane-1', name: 'Primary Plane' }],
      environments: [],
    };
    const { rerender } = render(<CodeEnvironments />);

    const nameInput = screen.getByLabelText('com_ui_name');
    fireEvent.change(nameInput, { target: { value: 'Workstation VM' } });
    const pairButton = screen.getByRole('button', { name: 'com_ui_code_environment_pair' });
    expect(pairButton).toBeEnabled();

    let callbacks: { onSuccess?: (result: unknown) => void; onError?: () => void } | undefined;
    mockPairMutation.mutate.mockImplementation((_payload, options) => {
      callbacks = options;
      mockPairMutation = { ...mockPairMutation, isLoading: true };
    });

    fireEvent.click(pairButton);
    rerender(<CodeEnvironments />);

    expect(pairButton).toBeDisabled();
    expect(pairButton).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByText('com_ui_code_environment_pair')).toHaveClass('opacity-0');
    expect(pairButton.querySelector('svg.spinner')).not.toBeNull();

    mockPairMutation = { ...mockPairMutation, isLoading: false };
    callbacks?.onError?.();
    rerender(<CodeEnvironments />);
    expect(mockShowToast).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'com_ui_code_environment_pairing_error',
        status: 'error',
      }),
    );
    expect(nameInput).toHaveValue('Workstation VM');
    expect(pairButton).toBeEnabled();
    expect(pairButton).not.toHaveAttribute('aria-busy');
  });

  test('keeps remove dialog open while pending, blocks cancel/escape, recovers on error, and closes on retry success', async () => {
    mockStatusQuery = {
      isLoading: false,
      isError: false,
      data: { environmentId: 'personal-vm', status: 'ready' },
    };
    mockEnvironmentsData = {
      controlPlanes: [],
      environments: [
        {
          resourceId: 'resource-1',
          id: 'personal-vm',
          name: 'Personal VM',
          type: 'attached',
          canDelete: true,
        },
      ],
    };

    const { rerender } = render(<CodeEnvironments />);
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_delete_var' }));

    const confirm = await screen.findByRole('button', { name: 'com_ui_delete' });
    const cancel = screen.getByRole('button', { name: /cancel/i });

    let callbacks: { onSuccess?: () => void; onError?: () => void } | undefined;
    mockDeleteMutation.mutate.mockImplementation((_id, options) => {
      callbacks = options;
      mockDeleteMutation = { ...mockDeleteMutation, isLoading: true };
    });

    fireEvent.click(confirm);
    rerender(<CodeEnvironments />);

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(confirm).toBeDisabled();
    expect(confirm).toHaveAttribute('aria-busy', 'true');
    expect(cancel).toBeDisabled();
    expect(confirm.querySelector('svg.spinner')).not.toBeNull();
    expect(confirm.querySelector('.opacity-0')).toHaveTextContent('com_ui_delete');

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    // Error keeps the dialog open, re-enables actions, and restores focus to confirm for retry.
    mockDeleteMutation = { ...mockDeleteMutation, isLoading: false };
    act(() => {
      callbacks?.onError?.();
    });
    rerender(<CodeEnvironments />);

    expect(mockShowToast).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'com_ui_code_environment_remove_error',
        status: 'error',
      }),
    );
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(confirm).toBeEnabled();
    expect(cancel).toBeEnabled();
    expect(confirm).toHaveFocus();

    // Retry succeeds and closes the dialog.
    fireEvent.click(confirm);
    rerender(<CodeEnvironments />);
    mockDeleteMutation = { ...mockDeleteMutation, isLoading: false };
    act(() => {
      callbacks?.onSuccess?.();
    });
    rerender(<CodeEnvironments />);

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(mockShowToast).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'com_ui_code_environment_removed',
        status: 'success',
      }),
    );
  });
});
