import React from 'react';
import axios from 'axios';
import { QueryKeys } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import CodeEnvironments from '../CodeEnvironments';

const mockShowToast = jest.fn();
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

jest.mock('~/data-provider', () => {
  const actualCodeEnvs = jest.requireActual('~/data-provider/CodeEnvironments');
  return {
    ...actualCodeEnvs,
    useCodeEnvironmentsQuery: () => ({
      isLoading: false,
      isError: false,
      data: mockEnvironmentsData,
    }),
    useCodeEnvironmentStatusQuery: () => mockStatusQuery,
  };
});

function renderCodeEnvironments() {
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  const utils = render(
    <QueryClientProvider client={queryClient}>
      <CodeEnvironments />
    </QueryClientProvider>,
  );
  return {
    queryClient,
    ...utils,
    rerenderComponent: () =>
      utils.rerender(
        <QueryClientProvider client={queryClient}>
          <CodeEnvironments />
        </QueryClientProvider>,
      ),
  };
}

describe('CodeEnvironments status', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockStatusQuery = { isLoading: true, isError: false };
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

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('shows status discovery while the worker is being checked', () => {
    renderCodeEnvironments();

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

    renderCodeEnvironments();

    expect(screen.getByText('com_ui_code_environment_status_ready')).toBeInTheDocument();
    expect(screen.getByText('native-srt · bash')).toBeInTheDocument();
  });

  test('distinguishes status transport failure from an offline worker', () => {
    mockStatusQuery = { isLoading: false, isError: true };
    const { rerenderComponent } = renderCodeEnvironments();
    expect(screen.getByText('com_ui_code_environment_status_unavailable')).toBeInTheDocument();

    mockStatusQuery = {
      isLoading: false,
      isError: false,
      data: { environmentId: 'personal-vm', status: 'offline' },
    };
    rerenderComponent();
    expect(screen.getByText('com_ui_code_environment_status_offline')).toBeInTheDocument();
  });

  test('preserves Pair button label, busy state, and input value across real mutation pending, failure, and retry', async () => {
    mockEnvironmentsData = {
      controlPlanes: [{ id: 'plane-1', name: 'Primary Plane' }],
      environments: [],
    };
    let rejectFirst!: (reason?: unknown) => void;
    let resolveSecond!: (value: { data: unknown }) => void;
    const postSpy = jest
      .spyOn(axios, 'post')
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );

    const { queryClient } = renderCodeEnvironments();
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');

    const nameInput = screen.getByLabelText('com_ui_name');
    fireEvent.change(nameInput, { target: { value: 'Workstation VM' } });
    const pairButton = screen.getByRole('button', { name: 'com_ui_code_environment_pair' });
    expect(pairButton).toBeEnabled();

    fireEvent.click(pairButton);

    await waitFor(() => expect(pairButton).toHaveAttribute('aria-busy', 'true'));
    expect(postSpy).toHaveBeenCalledTimes(1);
    expect(pairButton).toBeDisabled();
    expect(screen.getByText('com_ui_code_environment_pair')).toHaveClass('opacity-0');
    expect(pairButton.querySelector('svg.spinner')).not.toBeNull();

    rejectFirst(new Error('pair failed'));
    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'com_ui_code_environment_pairing_error',
          status: 'error',
        }),
      ),
    );
    await waitFor(() => expect(pairButton).toBeEnabled());
    expect(nameInput).toHaveValue('Workstation VM');
    expect(pairButton).not.toHaveAttribute('aria-busy');

    // Retry succeeds through the real mutation hook, clears input, and invalidates caches.
    fireEvent.click(pairButton);
    await waitFor(() => expect(pairButton).toHaveAttribute('aria-busy', 'true'));
    expect(postSpy).toHaveBeenCalledTimes(2);
    resolveSecond({
      data: {
        environment: {
          resourceId: 'res-new',
          id: 'vm-new',
          name: 'Workstation VM',
          type: 'attached',
          canDelete: true,
        },
        pairing: {
          workerId: 'worker-1',
          code: 'pair-code',
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          endpoint: 'https://example.test',
        },
      },
    });

    await waitFor(() => expect(nameInput).toHaveValue(''));
    expect(invalidateSpy).toHaveBeenCalledWith([QueryKeys.codeEnvironments]);
    expect(invalidateSpy).toHaveBeenCalledWith([QueryKeys.endpoints]);
  });

  test('keeps remove dialog open while real delete mutation is pending, blocks cancel/escape, recovers on error, and closes on retry success', async () => {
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

    let rejectFirst!: (reason?: unknown) => void;
    let resolveSecond!: (value: { data: unknown }) => void;
    const deleteSpy = jest
      .spyOn(axios, 'delete')
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );

    const { queryClient } = renderCodeEnvironments();
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');

    fireEvent.click(screen.getByRole('button', { name: 'com_ui_delete_var' }));

    const confirm = await screen.findByRole('button', { name: 'com_ui_delete' });
    const cancel = screen.getByRole('button', { name: /cancel/i });

    fireEvent.click(confirm);

    await waitFor(() => expect(confirm).toHaveAttribute('aria-busy', 'true'));
    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(confirm).toBeDisabled();
    expect(cancel).toBeDisabled();
    expect(confirm.querySelector('svg.spinner')).not.toBeNull();
    expect(confirm.querySelector('.opacity-0')).toHaveTextContent('com_ui_delete');

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    fireEvent.click(confirm);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(deleteSpy).toHaveBeenCalledTimes(1);

    // Error keeps the dialog open, re-enables actions, and restores focus to confirm for retry.
    rejectFirst(new Error('remove failed'));

    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'com_ui_code_environment_remove_error',
          status: 'error',
        }),
      ),
    );
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await waitFor(() => expect(confirm).toBeEnabled());
    expect(cancel).toBeEnabled();
    expect(confirm).toHaveFocus();

    // Retry succeeds, closes the dialog, and invalidates caches.
    fireEvent.click(confirm);
    await waitFor(() => expect(confirm).toHaveAttribute('aria-busy', 'true'));
    expect(deleteSpy).toHaveBeenCalledTimes(2);
    resolveSecond({
      data: {
        environment: {
          resourceId: 'resource-1',
          id: 'personal-vm',
          name: 'Personal VM',
          type: 'attached',
          canDelete: true,
        },
      },
    });

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(mockShowToast).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'com_ui_code_environment_removed',
        status: 'success',
      }),
    );
    expect(invalidateSpy).toHaveBeenCalledWith([QueryKeys.codeEnvironments]);
    expect(invalidateSpy).toHaveBeenCalledWith([QueryKeys.endpoints]);
  });
});
