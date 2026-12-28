/**
 * @jest-environment jsdom
 */
import React from 'react';
import { request } from 'librechat-data-provider';
import { renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  applyWatermarkToCachedMessages,
  loadLabeledImageBlob,
  resolveWatermarkOptions,
  useUpdateWatermark,
} from '../watermark';

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: {
    ...jest.requireActual('librechat-data-provider').request,
    authenticatedFetch: jest.fn(),
  },
}));

const authenticatedFetch = request.authenticatedFetch as jest.Mock;

function wrapper({ children }: { children: React.ReactNode }) {
  return React.createElement(QueryClientProvider, { client: new QueryClient() }, children);
}

describe('applyWatermarkToCachedMessages', () => {
  it('writes the saved watermark onto cached attachments and files', () => {
    const next = applyWatermarkToCachedMessages(
      [
        {
          messageId: 'm1',
          attachments: [{ file_id: 'gen-1', filename: 'gen.png' }],
          files: [{ file_id: 'gen-1', filename: 'gen.png' }],
        },
      ] as never,
      'm1',
      'gen-1',
      { enabled: false },
    );

    expect(next?.[0]?.attachments?.[0]).toEqual(
      expect.objectContaining({ watermark: { enabled: false } }),
    );
    expect(next?.[0]?.files?.[0]).toEqual(
      expect.objectContaining({ watermark: { enabled: false } }),
    );
  });
});

describe('resolveWatermarkOptions', () => {
  it('uses the chat language when the watermark language is automatic', () => {
    expect(
      resolveWatermarkOptions(null, 'nl-NL', {
        enabled: true,
        userConfigurable: true,
        languages: ['en', 'nl'],
        text: { en: 'AI-generated', nl: 'Gemaakt met AI' },
        position: 'bottom-right',
        size: 'large',
        language: 'auto',
        color: 'blackTransparent',
        includeMcp: false,
      }).language,
    ).toBe('nl');
  });

  it('resolves position to the upstream watermark position values', () => {
    expect(
      resolveWatermarkOptions(null, 'en', {
        enabled: true,
        userConfigurable: true,
        languages: ['en'],
        text: 'AI-generated',
        position: 'bottom-right',
        size: 'large',
        language: 'en',
        color: 'blackTransparent',
        includeMcp: false,
      }).position,
    ).toBe('bottom-right');
  });
});

describe('authenticated watermark requests', () => {
  beforeEach(() => {
    authenticatedFetch.mockReset();
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ watermark: { enabled: false } }),
      blob: async () => new Blob(['labeled'], { type: 'image/png' }),
    })) as unknown as typeof fetch;
  });

  it('saves a watermark choice with the session token', async () => {
    authenticatedFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ watermark: { enabled: false } }),
    });
    const { result } = renderHook(() => useUpdateWatermark('c1'), { wrapper });

    await result.current.updateWatermark({
      messageId: 'm1',
      fileId: 'f1',
      watermark: { enabled: false },
    });

    expect(authenticatedFetch).toHaveBeenCalledWith(
      '/api/messages/c1/m1/watermark',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ file_id: 'f1', enabled: false }),
      }),
    );
  });

  it('loads a labeled image with the session token', async () => {
    authenticatedFetch.mockResolvedValue({
      ok: true,
      blob: async () => new Blob(['labeled'], { type: 'image/png' }),
    });

    await loadLabeledImageBlob({
      fileId: 'f1',
      color: 'whiteTransparent',
      size: 'large',
      position: 'bottom-right',
      language: 'en',
    });

    expect(authenticatedFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/files/f1/labeled'),
      expect.objectContaining({ credentials: 'include' }),
    );
  });
});
