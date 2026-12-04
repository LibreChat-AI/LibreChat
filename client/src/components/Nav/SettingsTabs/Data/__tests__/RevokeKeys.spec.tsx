import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { RevokeKeys } from '../RevokeKeys';

const mockRevokeAllUserKeys = jest.fn();
const mockShowToast = jest.fn();

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockShowToast }),
}));

jest.mock('librechat-data-provider/react-query', () => {
  const { useMutation } = jest.requireActual('@tanstack/react-query');
  return {
    ...jest.requireActual('librechat-data-provider/react-query'),
    useRevokeAllUserKeysMutation: () => useMutation(() => mockRevokeAllUserKeys()),
  };
});

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

function renderRevokeKeys(props: React.ComponentProps<typeof RevokeKeys> = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <RevokeKeys {...props} />
    </QueryClientProvider>,
  );
}

describe('RevokeKeys', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('keeps the confirmation dialog open with reserved button label while pending, recovers on error, and closes on retry success', async () => {
    let rejectFirst!: (reason?: unknown) => void;
    let resolveSecond!: (value: unknown) => void;
    mockRevokeAllUserKeys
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

    const setDialogOpen = jest.fn();
    renderRevokeKeys({ setDialogOpen });

    const trigger = screen.getByRole('button', { name: 'com_ui_revoke_info' });
    fireEvent.click(trigger);

    const confirm = await screen.findByRole('button', { name: 'com_ui_revoke' });
    const cancel = screen.getByRole('button', { name: /cancel/i });

    fireEvent.click(confirm);

    await waitFor(() => expect(confirm).toHaveAttribute('aria-busy', 'true'));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(confirm).toBeDisabled();
    expect(cancel).toBeDisabled();
    expect(confirm.querySelector('.opacity-0')).toHaveTextContent('com_ui_revoke');
    expect(confirm.querySelector('svg.spinner')).not.toBeNull();

    // Escape and duplicate clicks are ignored while pending.
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    fireEvent.click(confirm);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(mockRevokeAllUserKeys).toHaveBeenCalledTimes(1);

    // Failure shows toast, keeps dialog open, re-enables buttons, and restores focus for retry.
    rejectFirst(new Error('revoke failed'));
    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'com_ui_revoke_key_error', status: 'error' }),
      ),
    );
    await waitFor(() => expect(confirm).toBeEnabled());
    expect(confirm).not.toHaveAttribute('aria-busy');
    expect(cancel).toBeEnabled();
    expect(confirm).toHaveFocus();
    expect(setDialogOpen).not.toHaveBeenCalled();

    // Retry succeeds and closes both the confirmation dialog and optional parent dialog.
    fireEvent.click(confirm);
    await waitFor(() => expect(confirm).toHaveAttribute('aria-busy', 'true'));
    expect(mockRevokeAllUserKeys).toHaveBeenCalledTimes(2);
    resolveSecond({});

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(setDialogOpen).toHaveBeenCalledWith(false);
  });
});
