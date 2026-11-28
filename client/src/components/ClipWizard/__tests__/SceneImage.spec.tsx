import { Provider, createStore } from 'jotai';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { clipWizardImagesAtom, clipWizardStoryboardAtom } from '~/store/clipWizard';
import { wizardConfig } from 'test/clipwizard';
import Storyboard from '../Storyboard';

jest.mock('@librechat/client', () =>
  jest.requireActual<typeof import('test/clipwizard')>('test/clipwizard').withNativeDropdown(),
);
const mockSvg = jest.fn();
const mockUpload = jest.fn();
const mockPrompt = jest.fn();
jest.mock('~/data-provider', () => ({
  useValidateClipStoryboardMutation: () => ({ mutate: jest.fn(), isLoading: false }),
  useClipStyleSampleQuery: () => ({ data: undefined, isLoading: false }),
  useEstimateClipWizardMutation: () => ({ mutate: jest.fn(), isLoading: false }),
  useDraftClipWizardMutation: () => ({ mutate: jest.fn() }),
  useChatClipWizardMutation: () => ({ mutate: jest.fn() }),
  useEditClipWizardMutation: () => ({ mutate: jest.fn(), isLoading: false }),
  useSceneSvgClipWizardMutation: () => ({ mutate: mockSvg, isLoading: false }),
  useScenePromptClipWizardMutation: () => ({ mutate: mockPrompt, isLoading: false }),
  useSceneUploadClipWizardMutation: () => ({ mutate: mockUpload, isLoading: false }),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key} ${JSON.stringify(values)}` : key,
}));

const config = {
  ...wizardConfig,
  sceneImages: { svg: true, upload: true, maxUploadMb: 1 },
  models: [{ id: 'fast', label: 'Fast' }],
  defaultModelId: 'fast',
} as typeof wizardConfig;

const sb = { title: 't', scenes: [{ type: 'hook', narration: 'a' }, { type: 'image', narration: 'b' }] };

function remount(store: ReturnType<typeof createStore>, cfg = config) {
  render(
    <Provider store={store}>
      <MemoryRouter>
        <Storyboard config={cfg} />
      </MemoryRouter>
    </Provider>,
  );
}

function mount(cfg = config, images?: { source: 'ai'; modelId: string }) {
  const store = createStore();
  store.set(clipWizardStoryboardAtom, sb);
  if (images) {
    store.set(clipWizardImagesAtom, images as never);
  }
  remount(store, cfg);
  return store;
}
const image = (store: ReturnType<typeof createStore>) => store.get(clipWizardStoryboardAtom)?.scenes[1].image;

describe('scene pictures', () => {
  beforeEach(() => jest.clearAllMocks());

  it('shows the control only on picture scenes and only when something is offered', () => {
    mount();
    expect(screen.queryByTestId('clipwizard-sceneimage-0')).toBeNull();
    expect(screen.getByTestId('clipwizard-sceneimage-1')).toBeTruthy();
  });

  it('is absent when nothing is offered', () => {
    mount({ ...config, sceneImages: { svg: false, upload: false, maxUploadMb: 1 }, imageSources: { ...config.imageSources, ai: false } });
    expect(screen.queryByTestId('clipwizard-sceneimage-1')).toBeNull();
  });

  it('draws an SVG, shows it as an image and removes it', async () => {
    mockSvg.mockImplementation((_vars, options) =>
      options.onSuccess({ svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"></svg>', credits: 1 }),
    );
    const store = mount();
    fireEvent.change(screen.getByRole('textbox', { name: /com_clipwizard_img_prompt/ }), {
      target: { value: 'a boat' },
    });
    fireEvent.click(screen.getByTestId('clipwizard-sceneimage-generate-1'));
    expect(mockSvg).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: 'fast', prompt: 'a boat' }),
      expect.anything(),
    );
    expect((image(store) as { source: string }).source).toBe('svg');
    const preview = await screen.findByTestId('clipwizard-sceneimage-preview-1');
    expect(preview.tagName).toBe('IMG');
    expect(preview.getAttribute('src')).toMatch(/^data:image\/svg\+xml;base64,/);
    fireEvent.click(screen.getByTestId('clipwizard-sceneimage-remove-1'));
    expect(image(store)).toBeUndefined();
  });

  it('shows the cost of the SELECTED image model before the AI picture is set', () => {
    const cfg = {
      ...config,
      imageModels: [
        { id: 'cheap', label: 'Cheap', source: 'openrouter', credits: 5 },
        { id: 'pricey', label: 'Pricey', source: 'openrouter', credits: 77 },
      ],
    } as typeof wizardConfig;
    const store = mount(cfg, { source: 'ai', modelId: 'pricey' });
    fireEvent.change(screen.getByTestId('clipwizard-sceneimage-kind-1'), { target: { value: 'ai' } });
    const cost = screen.getByTestId('clipwizard-sceneimage-cost-1').textContent ?? '';
    expect(cost).toContain('com_clipwizard_img_ai_cost');
    expect(cost).toContain('77');
    expect(cost).not.toContain('5}');
    fireEvent.change(screen.getByRole('textbox', { name: /com_clipwizard_img_prompt/ }), {
      target: { value: 'a wind farm' },
    });
    fireEvent.click(screen.getByTestId('clipwizard-sceneimage-generate-1'));
    expect(image(store)).toEqual({ source: 'ai', prompt: 'a wind farm' });
  });

  it('starts with an empty description, nothing generates until the user types, no bulk button', () => {
    mount();
    const box = screen.getByRole('textbox', { name: /com_clipwizard_img_prompt/ }) as HTMLTextAreaElement;
    expect(box.value).toBe('');
    expect(screen.getByTestId('clipwizard-sceneimage-generate-1')).toBeDisabled();
    expect(mockSvg).not.toHaveBeenCalled();
    expect(mockPrompt).not.toHaveBeenCalled();
    expect(screen.queryByText(/all scenes/i)).toBeNull();
    expect(screen.getByTestId('clipwizard-sceneimage-write-cost-1')).toBeTruthy();
  });

  it('writes a description only when asked and keeps source and text across a remount', () => {
    mockPrompt.mockImplementation((_vars, options) => options.onSuccess({ prompt: 'A calm sea at dawn', credits: 1 }));
    const store = mount();
    fireEvent.change(screen.getByTestId('clipwizard-sceneimage-kind-1'), { target: { value: 'ai' } });
    fireEvent.click(screen.getByTestId('clipwizard-sceneimage-write-1'));
    expect(mockPrompt).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: 'fast', scene: 1, kind: 'ai' }),
      expect.anything(),
    );
    cleanup();
    remount(store);
    expect((screen.getByRole('textbox', { name: /com_clipwizard_img_prompt/ }) as HTMLTextAreaElement).value).toBe(
      'A calm sea at dawn',
    );
    expect((screen.getByTestId('clipwizard-sceneimage-kind-1') as HTMLSelectElement).value).toBe('ai');
  });

  it('uploads a picture and refuses a file that is too big or the wrong type', async () => {
    mockUpload.mockImplementation((_vars, options) => options.onSuccess({ fileId: 'f1', mime: 'image/png' }));
    const store = mount();
    fireEvent.change(screen.getByTestId('clipwizard-sceneimage-kind-1'), { target: { value: 'upload' } });
    const input = screen.getByTestId('clipwizard-sceneimage-file-1');
    const big = new File([new Uint8Array(1024 * 1024 + 1)], 'a.png', { type: 'image/png' });
    fireEvent.change(input, { target: { files: [big] } });
    expect(await screen.findByText(/com_clipwizard_img_too_big/)).toBeTruthy();
    fireEvent.change(input, { target: { files: [new File(['x'], 'a.svg', { type: 'image/svg+xml' })] } });
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(mockUpload).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { files: [new File([new Uint8Array(64)], 'a.png', { type: 'image/png' })] } });
    await waitFor(() => expect(image(store)).toEqual({ source: 'file', file_id: 'f1' }));
  });

  it('shows a safe message when the model fails', () => {
    mockSvg.mockImplementation((_vars, options) =>
      options.onError({ response: { data: { error: { code: 'provider_failed' } } } }),
    );
    mount();
    fireEvent.change(screen.getByRole('textbox', { name: /com_clipwizard_img_prompt/ }), { target: { value: 'x' } });
    fireEvent.click(screen.getByTestId('clipwizard-sceneimage-generate-1'));
    expect(screen.getByText(/com_clipwizard_error_provider/)).toBeTruthy();
  });
});
