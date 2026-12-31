import React from 'react';
import axios from 'axios';
import { ToastContext } from '@librechat/client';
import { QueryKeys } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CodeEnvironmentsManager } from '../CodeEnvironments';

function renderCodeEnvironments() {
  const showToast = jest.fn();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, retryDelay: 0 }, mutations: { retry: false } },
  });
  const utils = render(
    <QueryClientProvider client={queryClient}>
      <ToastContext.Provider value={{ showToast }}>
        <CodeEnvironmentsManager />
      </ToastContext.Provider>
    </QueryClientProvider>,
  );
  return { queryClient, showToast, ...utils };
}

describe('CodeEnvironments', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const planes = [{ id: 'personal-computers', name: 'Personal computers' }];

  test('offers the two setup commands first when a computer can be approved in the browser', async () => {
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    jest.spyOn(axios, 'get').mockResolvedValue({
      data: {
        controlPlanes: planes,
        environments: [],
        setupInstance: 'https://chat.example.com',
      },
    });
    renderCodeEnvironments();

    expect(await screen.findByText('Connect a computer')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Copy to clipboard' }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        'npm install -g @librechat/code\nlc-code setup https://chat.example.com',
      ),
    );
    expect(screen.queryByRole('button', { name: 'Connect VM' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Use a pairing code instead' }));
    expect(await screen.findByRole('button', { name: 'Connect VM' })).toBeInTheDocument();
  });

  async function pair(endpoint: string) {
    jest.spyOn(axios, 'get').mockResolvedValue({
      data: { controlPlanes: planes, environments: [] },
    });
    jest.spyOn(axios, 'post').mockResolvedValueOnce({
      data: {
        pairing: {
          workerId: 'worker-1',
          code: 'pair-code',
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          endpoint,
        },
      },
    });
    renderCodeEnvironments();
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'VM' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect VM' }));
    return screen.findByText('One-time worker command');
  }

  test.each([
    ['http://192.168.1.20:3112/v1', 1],
    ['https://code.example.com/v1', 0],
  ])('warns about the pairing address %s this many times: %i', async (endpoint, count) => {
    await pair(endpoint);
    expect(screen.queryAllByText(/only use this on a network you trust/)).toHaveLength(count);
  });

  test('keeps only the pairing form when approval in the browser is off', async () => {
    jest
      .spyOn(axios, 'get')
      .mockResolvedValue({ data: { controlPlanes: planes, environments: [] } });
    renderCodeEnvironments();

    expect(await screen.findByRole('button', { name: 'Connect VM' })).toBeInTheDocument();
    expect(screen.queryByText('Connect a computer')).not.toBeInTheDocument();
  });

  test('shows status discovery while the worker is being checked', async () => {
    jest.spyOn(axios, 'get').mockImplementation((url) => {
      if (url === '/api/code-environments') {
        return Promise.resolve({
          data: {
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
          },
        });
      }
      return new Promise(() => {});
    });

    renderCodeEnvironments();

    expect(await screen.findByText('Checking')).toBeInTheDocument();
  });

  test('shows ready sandbox and runtime metadata', async () => {
    jest.spyOn(axios, 'get').mockImplementation((url) => {
      if (url === '/api/code-environments') {
        return Promise.resolve({
          data: {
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
          },
        });
      }
      return Promise.resolve({
        data: {
          environmentId: 'personal-vm',
          status: 'ready',
          sandboxProfile: 'native-srt',
          runtimes: ['bash'],
        },
      });
    });

    renderCodeEnvironments();

    expect(await screen.findByText('Ready')).toBeInTheDocument();
    expect(screen.getByText('native-srt · bash')).toBeInTheDocument();
  });

  test('distinguishes status transport failure from an offline worker', async () => {
    let failStatus = true;
    jest.spyOn(axios, 'get').mockImplementation((url) => {
      if (url === '/api/code-environments') {
        return Promise.resolve({
          data: {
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
          },
        });
      }
      if (failStatus) {
        return Promise.reject(new Error('network error'));
      }
      return Promise.resolve({
        data: { environmentId: 'personal-vm', status: 'offline' },
      });
    });

    const { queryClient } = renderCodeEnvironments();

    expect(await screen.findByText('Status unavailable')).toBeInTheDocument();

    failStatus = false;
    await queryClient.refetchQueries();
    expect(await screen.findByText('Offline')).toBeInTheDocument();
  });

  test('preserves Pair button label, busy state, and input value across real mutation pending, failure, and retry', async () => {
    jest.spyOn(axios, 'get').mockResolvedValue({
      data: {
        controlPlanes: [{ id: 'plane-1', name: 'Primary Plane' }],
        environments: [],
      },
    });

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

    const { queryClient, showToast } = renderCodeEnvironments();
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');

    const nameInput = await screen.findByLabelText('Name');
    fireEvent.change(nameInput, { target: { value: 'Workstation VM' } });
    const pairButton = screen.getByRole('button', { name: 'Connect VM' });
    expect(pairButton).toBeEnabled();

    fireEvent.click(pairButton);

    await waitFor(() => expect(pairButton).toHaveAttribute('aria-busy', 'true'));
    expect(postSpy).toHaveBeenCalledTimes(1);
    expect(pairButton).toBeDisabled();
    expect(screen.getByText('Connect VM')).toHaveClass('opacity-0');
    expect(pairButton.querySelector('svg.spinner')).not.toBeNull();

    rejectFirst(new Error('pair failed'));
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Could not create the code environment',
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
    jest.spyOn(axios, 'get').mockImplementation((url) => {
      if (url === '/api/code-environments') {
        return Promise.resolve({
          data: {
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
          },
        });
      }
      return Promise.resolve({
        data: { environmentId: 'personal-vm', status: 'ready' },
      });
    });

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

    const { queryClient, showToast } = renderCodeEnvironments();
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');

    fireEvent.click(await screen.findByRole('button', { name: 'Manage Personal VM' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Personal VM' }));
    const removeDialog = () => screen.getByRole('dialog', { name: 'Remove code environment?' });

    const confirm = await screen.findByRole('button', { name: 'Delete' });
    const cancel = screen.getByRole('button', { name: 'Cancel' });

    fireEvent.click(confirm);

    await waitFor(() => expect(confirm).toHaveAttribute('aria-busy', 'true'));
    expect(deleteSpy).toHaveBeenCalledWith('/api/code-environments/personal-vm');
    expect(removeDialog()).toBeInTheDocument();
    expect(confirm).toBeDisabled();
    expect(cancel).toBeDisabled();
    expect(confirm.querySelector('svg.spinner')).not.toBeNull();
    expect(confirm.querySelector('.opacity-0')).toHaveTextContent('Delete');

    fireEvent.keyDown(removeDialog(), { key: 'Escape' });
    fireEvent.click(confirm);
    expect(removeDialog()).toBeInTheDocument();
    expect(deleteSpy).toHaveBeenCalledTimes(1);

    // Error keeps the dialog open, re-enables actions, and restores focus to confirm for retry.
    rejectFirst(new Error('remove failed'));

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Could not revoke the code environment',
          status: 'error',
        }),
      ),
    );
    expect(removeDialog()).toBeInTheDocument();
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

    await waitFor(() =>
      expect(
        screen.queryByRole('dialog', { name: 'Remove code environment?' }),
      ).not.toBeInTheDocument(),
    );
    expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Code environment removed',
        status: 'success',
      }),
    );
    expect(invalidateSpy).toHaveBeenCalledWith([QueryKeys.codeEnvironments]);
    expect(invalidateSpy).toHaveBeenCalledWith([QueryKeys.endpoints]);
  });

  test('returns focus to the Manage button when the environment dialog closes', async () => {
    jest.spyOn(axios, 'get').mockImplementation((url) => {
      if (url === '/api/code-environments') {
        return Promise.resolve({
          data: {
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
          },
        });
      }
      return Promise.resolve({ data: { environmentId: 'personal-vm', status: 'ready' } });
    });

    renderCodeEnvironments();
    const manage = await screen.findByRole('button', { name: 'Manage Personal VM' });
    fireEvent.click(manage);
    const dialog = await screen.findByRole('dialog');
    fireEvent.keyDown(dialog, { key: 'Escape' });

    await waitFor(() => expect(manage).toHaveFocus());
  });

  test('retries failed load, omits Retry on 403, and keeps typed VM name when a refresh fails', async () => {
    const getSpy = jest
      .spyOn(axios, 'get')
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('still offline'))
      .mockResolvedValueOnce({ data: { controlPlanes: planes, environments: [] } });
    const { queryClient, unmount } = renderCodeEnvironments();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("Couldn't load code environments");
    expect(alert).not.toHaveTextContent('Try refreshing the page');
    const retry = screen.getByRole('button', { name: 'Retry' });
    fireEvent.click(retry);
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('Try refreshing the page'),
    );
    await waitFor(() => expect(retry).toHaveAttribute('aria-busy', 'false'), { timeout: 2500 });

    fireEvent.click(retry);
    const nameInput = await screen.findByLabelText('Name');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    fireEvent.change(nameInput, { target: { value: 'My unsaved VM' } });

    getSpy.mockRejectedValueOnce(new Error('poll failed'));
    await queryClient.refetchQueries([QueryKeys.codeEnvironments]);
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load code environments");
    expect(screen.getByLabelText('Name')).toHaveValue('My unsaved VM');
    unmount();

    getSpy.mockRejectedValueOnce({ isAxiosError: true, response: { status: 403 } });
    renderCodeEnvironments();
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load code environments");
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });
});
