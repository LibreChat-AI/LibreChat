import React from 'react';
import axios from 'axios';
import '@testing-library/jest-dom';
import { ToastContext } from '@librechat/client';
import userEvent from '@testing-library/user-event';
import { render, screen, waitFor } from '@testing-library/react';
import { EModelEndpoint, QueryKeys } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TPreset } from 'librechat-data-provider';
import { changeLanguageSafely, initializeI18n } from '~/locales/i18n';
import SaveAsPresetDialog from '../SaveAsPresetDialog';

jest.mock('react-i18next', () => {
  const actual = jest.requireActual('react-i18next');
  let cached: {
    t: typeof import('~/locales/i18n').default.t;
    i18n: Record<string, unknown>;
  } | null = null;
  return {
    ...actual,
    useTranslation: () => {
      if (!cached) {
        const i18n = jest.requireActual<typeof import('~/locales/i18n')>('~/locales/i18n').default;
        cached = {
          t: i18n.t.bind(i18n),
          i18n: {
            ...i18n,
            changeLanguage: jest.fn(),
          },
        };
      }
      return cached;
    },
  };
});

const basePreset: TPreset = {
  presetId: null,
  title: 'New Chat',
  endpoint: EModelEndpoint.openAI,
  model: 'gpt-4o',
};

function renderDialog(
  preset: TPreset = basePreset,
  onOpenChange: React.Dispatch<React.SetStateAction<boolean>> = jest.fn(),
) {
  const showToast = jest.fn();
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
    logger: { log: console.log, warn: console.warn, error: () => {} },
  });

  render(
    <QueryClientProvider client={client}>
      <ToastContext.Provider value={{ showToast }}>
        <SaveAsPresetDialog open={true} onOpenChange={onOpenChange} preset={preset} />
      </ToastContext.Provider>
    </QueryClientProvider>,
  );

  return { client, onOpenChange, showToast, user: userEvent.setup() };
}

describe('SaveAsPresetDialog', () => {
  beforeAll(async () => {
    await initializeI18n();
    await changeLanguageSafely('en');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('shows the localized preset name placeholder when the name field is cleared', async () => {
    const { user } = renderDialog({ ...basePreset, title: '' });

    const input = screen.getByRole('textbox', { name: 'Preset name' });
    expect(input).toHaveValue('');
    expect(input).toHaveAttribute('placeholder', 'Set a custom name for the preset');
    expect(input.getAttribute('placeholder')).not.toContain('something needs to go here');

    await user.type(input, 'Draft');
    await user.clear(input);
    expect(input).toHaveAttribute('placeholder', 'Set a custom name for the preset');
  });

  it('saves the entered preset name, shows a confirmation toast, and closes', async () => {
    let resolvePost!: (value: { data: TPreset }) => void;
    const postSpy = jest.spyOn(axios, 'post').mockImplementation(
      () =>
        new Promise<{ data: TPreset }>((resolve) => {
          resolvePost = resolve;
        }),
    );

    const onOpenChange = jest.fn();
    const { showToast, user } = renderDialog(basePreset, onOpenChange);

    const input = screen.getByRole('textbox', { name: 'Preset name' });
    await user.clear(input);
    await user.type(input, 'Research Preset');

    const saveButton = screen.getByRole('button', { name: 'Save' });
    await user.click(saveButton);

    await waitFor(() => expect(saveButton).toBeDisabled());
    expect(postSpy).toHaveBeenCalledTimes(1);
    expect(postSpy.mock.calls[0][0]).toBe('/api/presets');
    expect(JSON.parse(postSpy.mock.calls[0][1] as string)).toEqual(
      expect.objectContaining({ title: 'Research Preset' }),
    );

    resolvePost({ data: { ...basePreset, presetId: 'preset-1', title: 'Research Preset' } });

    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(showToast).toHaveBeenCalledWith({ message: '`Research Preset` Saved!' });
  });

  it('saves the configured Anthropic options for a custom endpoint', async () => {
    const options = { thinking: true, thinkingBudget: 2048, topK: 20, maxOutputTokens: 8192 };
    const preset = {
      ...basePreset,
      endpoint: 'Gateway',
      endpointType: EModelEndpoint.custom,
      model: 'claude-sonnet-4',
      ...options,
    };
    const post = jest.spyOn(axios, 'post').mockResolvedValue({ data: preset });
    const { client, user, onOpenChange } = renderDialog(preset);
    client.setQueryData([QueryKeys.endpoints], {
      Gateway: { customParams: { defaultParamsEndpoint: EModelEndpoint.anthropic } },
    });

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(JSON.parse(post.mock.calls[0][1] as string)).toMatchObject(options);
  });

  it('shows an error toast and keeps the dialog open when saving fails', async () => {
    jest.spyOn(axios, 'post').mockRejectedValue(new Error('save failed'));

    const onOpenChange = jest.fn();
    const { showToast, user } = renderDialog(basePreset, onOpenChange);

    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'There was an error saving your preset. Please try again.',
        }),
      ),
    );
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });
});
