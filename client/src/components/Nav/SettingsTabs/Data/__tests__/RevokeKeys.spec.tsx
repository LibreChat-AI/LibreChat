import React from 'react';
import axios from 'axios';
import { ToastContext } from '@librechat/client';
import { QueryKeys } from 'librechat-data-provider';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { RevokeKeys } from '../RevokeKeys';

function UserKeyObserver({ fetchKey }: { fetchKey: () => Promise<{ expiresAt: string | null }> }) {
  useQuery([QueryKeys.name, 'openAI'], fetchKey, { retry: false });
  return null;
}

function renderRevokeKeys(
  props: React.ComponentProps<typeof RevokeKeys> = {},
  fetchKey?: () => Promise<{ expiresAt: string | null }>,
) {
  const showToast = jest.fn();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return {
    queryClient,
    showToast,
    ...render(
      <QueryClientProvider client={queryClient}>
        <ToastContext.Provider value={{ showToast }}>
          {fetchKey && <UserKeyObserver fetchKey={fetchKey} />}
          <RevokeKeys {...props} />
        </ToastContext.Provider>
      </QueryClientProvider>,
    ),
  };
}

describe('RevokeKeys', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('exercises the real revoke mutation including awaited key invalidation, error recovery, and retry close', async () => {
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

    let resolveInvalidatedKey!: (value: { expiresAt: string | null }) => void;
    const fetchKey = jest
      .fn<Promise<{ expiresAt: string | null }>, []>()
      .mockResolvedValueOnce({ expiresAt: '2026-12-31T00:00:00.000Z' })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveInvalidatedKey = resolve;
          }),
      );

    const setDialogOpen = jest.fn();
    const { queryClient, showToast } = renderRevokeKeys({ setDialogOpen }, fetchKey);
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');
    await waitFor(() => expect(fetchKey).toHaveBeenCalledTimes(1));

    const trigger = screen.getByRole('button', { name: 'Revoke all provider API keys' });
    fireEvent.click(trigger);

    const confirm = await screen.findByRole('button', { name: 'Revoke' });
    const cancel = screen.getByRole('button', { name: 'Cancel' });

    fireEvent.click(confirm);

    await waitFor(() => expect(confirm).toHaveAttribute('aria-busy', 'true'));
    expect(deleteSpy).toHaveBeenCalledWith('/api/keys?all=true');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(confirm).toBeDisabled();
    expect(cancel).toBeDisabled();
    expect(confirm.querySelector('.opacity-0')).toHaveTextContent('Revoke');
    expect(confirm.querySelector('svg.spinner')).not.toBeNull();

    // Escape and duplicate clicks are ignored while pending.
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    fireEvent.click(confirm);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(deleteSpy).toHaveBeenCalledTimes(1);

    // Failure shows toast, keeps dialog open, re-enables buttons, and restores focus for retry.
    rejectFirst(new Error('revoke failed'));
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Failed to revoke API key. Please try again.',
          status: 'error',
        }),
      ),
    );
    await waitFor(() => expect(confirm).toBeEnabled());
    expect(confirm).not.toHaveAttribute('aria-busy');
    expect(cancel).toBeEnabled();
    expect(confirm).toHaveFocus();
    expect(setDialogOpen).not.toHaveBeenCalled();

    // Retry succeeds: stays pending and open while awaited invalidateUserKey refetches.
    fireEvent.click(confirm);
    await waitFor(() => expect(confirm).toHaveAttribute('aria-busy', 'true'));
    expect(deleteSpy).toHaveBeenCalledTimes(2);
    resolveSecond({ data: {} });

    await waitFor(() => expect(fetchKey).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(confirm).toHaveAttribute('aria-busy', 'true');
    expect(confirm).toBeDisabled();
    expect(setDialogOpen).not.toHaveBeenCalled();

    // Once user-key invalidation settles, dialog closes and dependent caches are invalidated.
    resolveInvalidatedKey({ expiresAt: null });

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(setDialogOpen).toHaveBeenCalledWith(false);
    expect(invalidateSpy).toHaveBeenCalledWith([QueryKeys.name]);
    expect(invalidateSpy).toHaveBeenCalledWith([QueryKeys.assistantDocs]);
    expect(invalidateSpy).toHaveBeenCalledWith([QueryKeys.mcpTools]);
    expect(invalidateSpy).toHaveBeenCalledWith([QueryKeys.actions]);
    expect(invalidateSpy).toHaveBeenCalledWith([QueryKeys.tools]);
  });
});
