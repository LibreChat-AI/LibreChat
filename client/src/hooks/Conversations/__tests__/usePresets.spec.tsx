import axios from 'axios';
import { MemoryRouter } from 'react-router-dom';
import { useAtomValue, useSetAtom } from 'jotai';
import { ToastContext } from '@librechat/client';
import { act, renderHook, waitFor } from '@testing-library/react';
import { filesFamily, presetFamily } from '@librechat/chat/react';
import { EModelEndpoint, QueryKeys } from 'librechat-data-provider';
import { RecoilRoot, useRecoilValue, useSetRecoilState } from 'recoil';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TConversation, TPreset, TStartupConfig } from 'librechat-data-provider';
import type { MutableSnapshot } from 'recoil';
import type { ReactNode } from 'react';
import type { ExtendedFile } from '~/common';
import translationEn from '~/locales/en/translation.json';
import { AuthContextProvider } from '~/hooks/AuthContext';
import { startupConfigKey } from '~/data-provider';
import usePresets from '../usePresets';
import store from '~/store';

/** Counts the times the library is actually evaluated, which only the lazy loader may trigger. */
const mockEvaluated = jest.fn();
const mockExportFromJSON = jest.fn();
const mockShowToast = jest.fn();

jest.mock('export-from-json', () => {
  mockEvaluated('export-from-json');
  return Object.assign(mockExportFromJSON, { types: { json: 'json' } });
});

const preset = { title: 'My preset', endpoint: 'openAI', model: 'gpt-4o' } as TPreset;

/** The hook runs on the real providers, stores and data layer; only the HTTP client is faked. */
function wrapper(
  seed?: (client: QueryClient) => void,
  initRecoil?: (snap: MutableSnapshot) => void,
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  seed?.(client);
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>
        <RecoilRoot initializeState={initRecoil}>
          <MemoryRouter>
            <AuthContextProvider authConfig={{ loginRedirect: '', test: true }}>
              <ToastContext.Provider value={{ showToast: mockShowToast }}>
                {children}
              </ToastContext.Provider>
            </AuthContextProvider>
          </MemoryRouter>
        </RecoilRoot>
      </QueryClientProvider>
    );
  };
}

function setup() {
  const hook = renderHook(
    () => ({ presets: usePresets(), setPreset: useSetAtom(presetFamily(0)) }),
    { wrapper: wrapper() },
  );
  act(() => hook.result.current.setPreset(preset));
  return hook;
}

describe('exportPreset', () => {
  beforeEach(() => {
    jest.spyOn(axios, 'get').mockResolvedValue({ data: {} });
  });

  afterEach(() => {
    delete window.__lcRecoverStaleAssets;
  });

  it('does not load the export library when the hook is imported, rendered or has no preset', async () => {
    expect(mockEvaluated).not.toHaveBeenCalled();
    const { result } = renderHook(() => usePresets(), { wrapper: wrapper() });
    await act(async () => {
      await result.current.exportPreset();
    });
    expect(mockEvaluated).not.toHaveBeenCalled();
  });

  it('loads the library on demand and exports the preset as JSON', async () => {
    const { result } = setup();
    await act(async () => {
      await result.current.presets.exportPreset();
    });
    expect(mockEvaluated).toHaveBeenCalledTimes(1);
    expect(mockExportFromJSON).toHaveBeenCalledWith(
      expect.objectContaining({
        fileName: 'My_preset',
        exportType: 'json',
        data: expect.objectContaining({ endpoint: 'openAI', model: 'gpt-4o' }),
      }),
    );
    expect(mockShowToast).not.toHaveBeenCalled();
  });

  it('tells the user when the library chunk cannot load and asks for stale-asset recovery', async () => {
    const recover = jest.fn(() => false);
    window.__lcRecoverStaleAssets = recover;
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const { result } = setup();
    jest.resetModules();
    jest.doMock('export-from-json', () => {
      throw new TypeError('Failed to fetch dynamically imported module: /assets/export-old.js');
    });

    await act(async () => {
      await result.current.presets.exportPreset();
    });

    expect(mockShowToast).toHaveBeenCalledWith(
      expect.objectContaining({ message: translationEn.com_endpoint_preset_export_error }),
    );
    expect(recover).toHaveBeenCalledTimes(1);
    expect(mockExportFromJSON).not.toHaveBeenCalled();
  });
});

describe('onSelectPreset', () => {
  beforeEach(() => {
    jest.spyOn(axios, 'get').mockResolvedValue({ data: {} });
  });

  it('keeps the attachments of the unsent chat it is picked for', () => {
    const upload = {
      file_id: 'kept-upload',
      temp_file_id: 'client-kept-upload',
      filepath: '/uploads/kept.txt',
      source: 'local',
      progress: 1,
    } as ExtendedFile;
    const { result } = renderHook(
      () => ({
        presets: usePresets(),
        files: useAtomValue(filesFamily(0)),
        setFiles: useSetAtom(filesFamily(0)),
        setConversation: useSetRecoilState(store.conversationByIndex(0)),
      }),
      { wrapper: wrapper() },
    );
    act(() => {
      result.current.setConversation({
        conversationId: 'new',
        endpoint: 'openAI',
        model: 'gpt-4o',
      } as TConversation);
      result.current.setFiles(new Map([['client-kept-upload', upload]]));
    });

    act(() =>
      result.current.presets.onSelectPreset({
        title: 'Claude preset',
        endpoint: 'anthropic',
        model: 'claude-sonnet-4-5',
      } as TPreset),
    );

    expect(Array.from(result.current.files.keys())).toEqual(['client-kept-upload']);
  });

  it('keeps the preset model spec when it still matches a configured spec and clears stale ones', async () => {
    const startupConfig = {
      modelSpecs: {
        list: [
          {
            name: 'local-chat',
            label: 'Local Chat',
            preset: { endpoint: 'openAI', model: 'gpt-4o' },
          },
        ],
      },
    } as TStartupConfig;
    const { result } = renderHook(
      () => ({
        presets: usePresets(),
        conversation: useRecoilValue(store.conversationByIndex(0)),
      }),
      {
        wrapper: wrapper((client) => {
          client.setQueryData(startupConfigKey(false), startupConfig);
          client.setQueryData(startupConfigKey(true), startupConfig);
          client.setQueryData([QueryKeys.endpoints], { openAI: { order: 0 } });
        }),
      },
    );

    await act(async () => {
      result.current.presets.onSelectPreset({
        presetId: 'p-valid',
        title: 'Valid spec preset',
        endpoint: 'openAI',
        model: 'gpt-4o',
        spec: 'local-chat',
      } as TPreset);
    });
    expect(result.current.conversation?.spec).toBe('local-chat');

    await act(async () => {
      result.current.presets.onSelectPreset({
        presetId: 'p-stale',
        title: 'Stale spec preset',
        endpoint: 'openAI',
        model: 'gpt-4o-mini',
        spec: 'local-chat',
      } as TPreset);
    });
    expect(result.current.conversation?.spec).toBeUndefined();
  });

  it('clears a previous model spec greeting when switching an existing conversation to a plain preset', async () => {
    const { result } = renderHook(
      () => ({
        presets: usePresets(),
        conversation: useRecoilValue(store.conversationByIndex(0)),
        setConversation: useSetRecoilState(store.conversationByIndex(0)),
      }),
      {
        wrapper: wrapper((client) => {
          client.setQueryData([QueryKeys.endpoints], { [EModelEndpoint.openAI]: { order: 0 } });
        }),
      },
    );

    act(() => {
      result.current.setConversation({
        conversationId: 'convo-1',
        endpoint: EModelEndpoint.openAI,
        model: 'gpt-4o',
        spec: 'greeting-spec',
        iconURL: '/spec.png',
        modelLabel: 'Greeting Spec',
        greeting: 'This greeting belongs to Greeting Spec only.',
      } as TConversation);
    });

    await act(async () => {
      result.current.presets.onSelectPreset({
        title: 'Plain preset',
        endpoint: EModelEndpoint.openAI,
        model: 'gpt-4o',
      } as TPreset);
    });

    expect(result.current.conversation?.spec).toBeNull();
    expect(result.current.conversation?.greeting).toBeUndefined();
  });

  it('replaces a previous model spec greeting with the selected preset greeting', async () => {
    const { result } = renderHook(
      () => ({
        presets: usePresets(),
        conversation: useRecoilValue(store.conversationByIndex(0)),
        setConversation: useSetRecoilState(store.conversationByIndex(0)),
      }),
      {
        wrapper: wrapper((client) => {
          client.setQueryData([QueryKeys.endpoints], { [EModelEndpoint.openAI]: { order: 0 } });
        }),
      },
    );

    act(() => {
      result.current.setConversation({
        conversationId: 'convo-1',
        endpoint: EModelEndpoint.openAI,
        model: 'gpt-4o',
        spec: 'greeting-spec',
        greeting: 'Old spec greeting',
      } as TConversation);
    });

    await act(async () => {
      result.current.presets.onSelectPreset({
        title: 'Greeting preset',
        endpoint: EModelEndpoint.openAI,
        model: 'gpt-4o',
        greeting: 'Welcome from preset!',
      } as TPreset);
    });

    expect(result.current.conversation?.spec).toBeNull();
    expect(result.current.conversation?.greeting).toBe('Welcome from preset!');
  });

  it('loads a pinned preset even when defaultPreset already holds a default model spec', () => {
    const pinned = {
      presetId: 'p-pinned',
      title: 'Large notes',
      defaultPreset: true,
      endpoint: 'openAI',
      model: 'gpt-4o',
      spec: 'local-chat',
    } as TPreset;
    const { result } = renderHook(
      () => ({
        presets: usePresets(),
        defaultPreset: useRecoilValue(store.defaultPreset),
      }),
      {
        wrapper: wrapper(
          (client) => {
            client.setQueryData([QueryKeys.presets], [pinned]);
          },
          ({ set }) => {
            set(store.defaultPreset, {
              endpoint: 'openAI',
              model: 'gpt-4o-mini',
              spec: 'default-spec',
            } as TPreset);
          },
        ),
      },
    );

    expect(result.current.defaultPreset).toEqual(pinned);
  });
});

describe('submitPreset', () => {
  beforeEach(() => {
    jest.spyOn(axios, 'get').mockResolvedValue({ data: {} });
  });

  it('sends null for cleared fields without unsetting server-managed metadata', async () => {
    const stored = {
      _id: 'mongo-id',
      presetId: 'preset-1',
      user: 'user-1',
      title: 'Preset One',
      endpoint: 'FakeLocal',
      endpointType: EModelEndpoint.custom,
      model: 'fake-echo',
      promptPrefix: 'Always answer in French.',
      max_tokens: 512,
      temperature: 0.3,
      resendFiles: true,
      maxContextTokens: 30400,
      isArchived: false,
      tags: [],
      defaultPreset: true,
      order: 0,
    } as TPreset;

    const postSpy = jest.spyOn(axios, 'post').mockResolvedValue({
      data: {
        presetId: 'preset-1',
        title: 'Preset One',
        endpoint: 'FakeLocal',
        endpointType: EModelEndpoint.custom,
        model: 'fake-echo',
        temperature: 0.3,
        resendFiles: true,
        maxContextTokens: 30400,
        defaultPreset: true,
        order: 0,
      },
    });

    const { result } = renderHook(
      () => ({
        presets: usePresets(),
        setPreset: useSetAtom(presetFamily(0)),
        defaultPreset: useRecoilValue(store.defaultPreset),
      }),
      {
        wrapper: wrapper(
          (client) => {
            client.setQueryData([QueryKeys.presets], [stored]);
          },
          ({ set }) => {
            set(store.defaultPreset, stored);
          },
        ),
      },
    );

    act(() => {
      result.current.setPreset({
        presetId: 'preset-1',
        title: 'Preset One',
        endpoint: 'FakeLocal',
        endpointType: EModelEndpoint.custom,
        model: 'fake-echo',
        temperature: 0.3,
        resendFiles: true,
        maxContextTokens: 30400,
      } as TPreset);
    });

    await act(async () => {
      result.current.presets.submitPreset();
    });

    await waitFor(() => expect(postSpy).toHaveBeenCalledTimes(1));
    expect(postSpy.mock.calls[0][0]).toBe('/api/presets');

    const payload = JSON.parse(postSpy.mock.calls[0][1] as string) as Record<string, unknown>;
    expect(payload).toEqual(
      expect.objectContaining({
        presetId: 'preset-1',
        promptPrefix: null,
        max_tokens: null,
        temperature: 0.3,
      }),
    );
    expect(payload).not.toHaveProperty('isArchived');
    expect(payload).not.toHaveProperty('tags');
    expect(payload).not.toHaveProperty('defaultPreset');
    expect(payload).not.toHaveProperty('order');
    expect(payload).not.toHaveProperty('_id');
    expect(payload).not.toHaveProperty('user');
    await waitFor(() => {
      expect(result.current.defaultPreset?.promptPrefix).toBeUndefined();
      expect(result.current.defaultPreset?.max_tokens).toBeUndefined();
    });
  });

  it('sends null for cleared empty strings on Anthropic presets', async () => {
    const stored = {
      presetId: 'preset-anthropic',
      title: 'Claude Preset',
      endpoint: EModelEndpoint.anthropic,
      model: 'claude-sonnet-4-5',
      promptPrefix: 'Be concise.',
      maxOutputTokens: 1024,
    } as TPreset;

    const postSpy = jest.spyOn(axios, 'post').mockResolvedValue({
      data: {
        presetId: 'preset-anthropic',
        title: 'Claude Preset',
        endpoint: EModelEndpoint.anthropic,
        model: 'claude-sonnet-4-5',
      },
    });

    const { result } = renderHook(
      () => ({
        presets: usePresets(),
        setPreset: useSetAtom(presetFamily(0)),
      }),
      {
        wrapper: wrapper((client) => {
          client.setQueryData([QueryKeys.presets], [stored]);
        }),
      },
    );

    act(() => {
      result.current.setPreset({
        presetId: 'preset-anthropic',
        title: 'Claude Preset',
        endpoint: EModelEndpoint.anthropic,
        model: 'claude-sonnet-4-5',
        promptPrefix: '',
      } as TPreset);
    });

    await act(async () => {
      result.current.presets.submitPreset();
    });

    await waitFor(() => expect(postSpy).toHaveBeenCalledTimes(1));
    expect(postSpy.mock.calls[0][0]).toBe('/api/presets');

    const payload = JSON.parse(postSpy.mock.calls[0][1] as string) as Record<string, unknown>;
    expect(payload).toEqual(
      expect.objectContaining({
        presetId: 'preset-anthropic',
        promptPrefix: null,
        maxOutputTokens: null,
      }),
    );
  });
});
