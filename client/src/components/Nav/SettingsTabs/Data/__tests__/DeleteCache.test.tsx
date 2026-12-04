import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { setCachedTTSAudio, getTTSCacheGeneration } from '~/utils';
import { DeleteCache } from '../DeleteCache';

const mockShowToast = jest.fn();
const mockClearTTSCache = jest.fn<Promise<void>, []>();

jest.mock('~/utils', () => {
  const actual = jest.requireActual('~/utils');
  return {
    ...actual,
    clearTTSCache: () => mockClearTTSCache(),
  };
});

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockShowToast }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

const deleteButton = () => screen.getByRole('button', { name: 'com_nav_delete_cache_storage' });

describe('DeleteCache', () => {
  const has = jest.fn(async (_name: string) => false);
  const del = jest.fn(async (_name: string) => true);

  beforeEach(() => {
    jest.clearAllMocks();
    const actualUtils = jest.requireActual('~/utils');
    mockClearTTSCache.mockImplementation(() => actualUtils.clearTTSCache());
    has.mockResolvedValue(false);
    del.mockResolvedValue(true);
    Object.defineProperty(globalThis, 'caches', {
      value: { has, delete: del },
      configurable: true,
    });
    actualUtils.clearTTSCache();
  });

  afterEach(() => {
    Reflect.deleteProperty(globalThis, 'caches');
  });

  it('is disabled when nothing is cached in memory or left on disk', async () => {
    render(<DeleteCache />);
    await waitFor(() => expect(has).toHaveBeenCalled());
    expect(deleteButton()).toBeDisabled();
  });

  it('is enabled while audio is cached in this tab', async () => {
    setCachedTTSAudio('key', new Blob(['audio']), getTTSCacheGeneration());
    render(<DeleteCache />);
    await waitFor(() => expect(deleteButton()).toBeEnabled());
  });

  it("stays available when an earlier build's cache could not be deleted at startup", async () => {
    has.mockImplementation(async (name: string) => name === 'tts-responses');
    render(<DeleteCache />);
    await waitFor(() => expect(deleteButton()).toBeEnabled());
  });

  it('keeps the dialog open with reserved button label and disabled controls while cache clearing is pending', async () => {
    let resolveDelete!: (value: boolean) => void;
    has.mockImplementation(async (name: string) => name === 'tts-responses');
    del.mockImplementation((name: string) =>
      name === 'tts-responses'
        ? new Promise<boolean>((resolve) => {
            resolveDelete = resolve;
          })
        : Promise.resolve(true),
    );

    render(<DeleteCache />);
    await waitFor(() => expect(deleteButton()).toBeEnabled());

    fireEvent.click(deleteButton());
    const confirm = await screen.findByRole('button', { name: 'com_ui_delete' });
    const cancel = screen.getByRole('button', { name: /cancel/i });

    del.mockClear();
    fireEvent.click(confirm);

    await waitFor(() => expect(confirm).toHaveAttribute('aria-busy', 'true'));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(confirm).toBeDisabled();
    expect(cancel).toBeDisabled();
    expect(confirm.querySelector('.opacity-0')).toHaveTextContent('com_ui_delete');
    expect(confirm.querySelector('svg.spinner')).not.toBeNull();

    // Escape and duplicate clicks are ignored while pending.
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    fireEvent.click(confirm);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(del.mock.calls.filter(([name]) => name === 'tts-responses')).toHaveLength(1);

    has.mockResolvedValue(false);
    resolveDelete(true);

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(deleteButton()).toBeDisabled();
  });

  it('stays available after a delete whose legacy cache could not be removed', async () => {
    setCachedTTSAudio('key', new Blob(['audio']), getTTSCacheGeneration());
    has.mockImplementation(async (name: string) => name === 'tts-responses');
    render(<DeleteCache />);
    await waitFor(() => expect(deleteButton()).toBeEnabled());

    has.mockClear();
    fireEvent.click(deleteButton());
    fireEvent.click(await screen.findByRole('button', { name: 'com_ui_delete' }));
    /** The recheck after the delete finds the legacy cache still there. */
    await waitFor(() => expect(has).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(deleteButton()).toBeEnabled();
  });

  it('recovers with an error toast and restored focus if clearing throws unexpectedly', async () => {
    setCachedTTSAudio('key', new Blob(['audio']), getTTSCacheGeneration());
    has.mockResolvedValueOnce(false);
    render(<DeleteCache />);
    await waitFor(() => expect(deleteButton()).toBeEnabled());

    mockClearTTSCache.mockRejectedValueOnce(new Error('storage failure'));

    fireEvent.click(deleteButton());
    const confirm = await screen.findByRole('button', { name: 'com_ui_delete' });
    fireEvent.click(confirm);

    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'com_ui_clear_cache_error', status: 'error' }),
      ),
    );
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await waitFor(() => expect(confirm).toBeEnabled());
    expect(confirm).toHaveFocus();
  });
});
