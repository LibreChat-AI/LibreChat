import React from 'react';
import { ToastContext } from '@librechat/client';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import * as ttscache from '~/utils/ttscache';
import { DeleteCache } from '../DeleteCache';

const deleteButton = () => screen.getByRole('button', { name: 'Delete TTS cache storage' });

function renderDeleteCache() {
  const showToast = jest.fn();
  return {
    showToast,
    ...render(
      <ToastContext.Provider value={{ showToast }}>
        <DeleteCache />
      </ToastContext.Provider>,
    ),
  };
}

describe('DeleteCache', () => {
  const has = jest.fn(async (_name: string) => false);
  const del = jest.fn(async (_name: string) => true);

  beforeEach(() => {
    jest.clearAllMocks();
    has.mockResolvedValue(false);
    del.mockResolvedValue(true);
    Object.defineProperty(globalThis, 'caches', {
      value: { has, delete: del },
      configurable: true,
    });
    ttscache.clearTTSCache();
  });

  afterEach(() => {
    Reflect.deleteProperty(globalThis, 'caches');
  });

  it('is disabled when nothing is cached in memory or left on disk', async () => {
    renderDeleteCache();
    await waitFor(() => expect(has).toHaveBeenCalled());
    expect(deleteButton()).toBeDisabled();
  });

  it('is enabled while audio is cached in this tab', async () => {
    ttscache.setCachedTTSAudio('key', new Blob(['audio']), ttscache.getTTSCacheGeneration());
    renderDeleteCache();
    await waitFor(() => expect(deleteButton()).toBeEnabled());
  });

  it("stays available when an earlier build's cache could not be deleted at startup", async () => {
    has.mockImplementation(async (name: string) => name === 'tts-responses');
    renderDeleteCache();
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

    renderDeleteCache();
    await waitFor(() => expect(deleteButton()).toBeEnabled());

    fireEvent.click(deleteButton());
    const confirm = await screen.findByRole('button', { name: 'Delete' });
    const cancel = screen.getByRole('button', { name: 'Cancel' });

    del.mockClear();
    fireEvent.click(confirm);

    await waitFor(() => expect(confirm).toHaveAttribute('aria-busy', 'true'));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(confirm).toBeDisabled();
    expect(cancel).toBeDisabled();
    expect(confirm.querySelector('.opacity-0')).toHaveTextContent('Delete');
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
    ttscache.setCachedTTSAudio('key', new Blob(['audio']), ttscache.getTTSCacheGeneration());
    has.mockImplementation(async (name: string) => name === 'tts-responses');
    renderDeleteCache();
    await waitFor(() => expect(deleteButton()).toBeEnabled());

    has.mockClear();
    fireEvent.click(deleteButton());
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    /** The recheck after the delete finds the legacy cache still there. */
    await waitFor(() => expect(has).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(deleteButton()).toBeEnabled();
  });

  it('recovers with an error toast and restored focus if Cache Storage access throws', async () => {
    ttscache.setCachedTTSAudio('key', new Blob(['audio']), ttscache.getTTSCacheGeneration());
    has.mockResolvedValueOnce(false);
    const { showToast } = renderDeleteCache();
    await waitFor(() => expect(deleteButton()).toBeEnabled());

    fireEvent.click(deleteButton());
    const confirm = await screen.findByRole('button', { name: 'Delete' });

    const clearSpy = jest.spyOn(ttscache, 'clearTTSCache').mockImplementationOnce(() => {
      throw new Error('SecurityError');
    });

    fireEvent.click(confirm);

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Failed to clear cache', status: 'error' }),
      ),
    );
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await waitFor(() => expect(confirm).toBeEnabled());
    expect(confirm).toHaveFocus();
  });
});
