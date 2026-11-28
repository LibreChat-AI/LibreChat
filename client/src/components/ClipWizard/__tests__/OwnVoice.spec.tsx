import { Provider, createStore } from 'jotai';
import { MemoryRouter } from 'react-router-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { clipWizardOwnVoiceAtom, clipWizardVoiceIdAtom } from '~/store/clipWizard';
import { wizardConfig } from 'test/clipwizard';
import Settings from '../Settings';

const mockUpload = jest.fn();
jest.mock('@librechat/client', () =>
  jest.requireActual<typeof import('test/clipwizard')>('test/clipwizard').withNativeDropdown(),
);
jest.mock('~/data-provider', () => ({
  useDraftClipWizardMutation: () => ({ mutate: jest.fn(), isLoading: false }),
  useClipVoiceSampleMutation: () => ({ mutate: jest.fn() }),
  useClipStyleSampleQuery: () => ({ data: undefined, isLoading: false }),
  useVoiceUploadClipWizardMutation: () => ({ mutate: mockUpload, isLoading: false }),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key} ${JSON.stringify(values)}` : key,
}));

const config = { ...wizardConfig, ownVoice: { enabled: true, maxUploadMb: 1, maxSeconds: 60 } };

function mount(cfg = config) {
  const store = createStore();
  store.set(clipWizardVoiceIdAtom, 'v1');
  render(
    <Provider store={store}>
      <MemoryRouter>
        <Settings config={cfg} />
      </MemoryRouter>
    </Provider>,
  );
  return store;
}

const pick = (file: File) =>
  fireEvent.change(screen.getByTestId('clipwizard-ownvoice-file'), { target: { files: [file] } });
const audio = (size = 64, type = 'audio/mpeg') => new File([new Uint8Array(size)], 'a.mp3', { type });

describe('own voice', () => {
  beforeEach(() => {
    mockUpload.mockReset();
    (URL as unknown as { createObjectURL: unknown }).createObjectURL = jest.fn(() => 'blob:x');
    (URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = jest.fn();
  });

  it('is absent when the deployment leaves it off', () => {
    mount({ ...config, ownVoice: { ...config.ownVoice, enabled: false } });
    expect(screen.queryByTestId('clipwizard-ownvoice')).toBeNull();
  });

  it('uploads a file, replaces the catalogue voice, shows a preview and the approximate-timing note', async () => {
    mockUpload.mockImplementation((_vars, options) =>
      options.onSuccess({ fileId: 'file-1', mime: 'audio/mpeg', durationSec: 12.5 }),
    );
    const store = mount();
    pick(audio());
    await waitFor(() => expect(store.get(clipWizardOwnVoiceAtom)).toEqual({ fileId: 'file-1', durationSec: 12.5 }));
    expect(mockUpload).toHaveBeenCalledWith({ base64: expect.any(String) }, expect.anything());
    expect(screen.getByLabelText('com_clipwizard_own_preview').tagName).toBe('AUDIO');
    expect(screen.getByText('com_clipwizard_own_approx')).toBeTruthy();
    fireEvent.click(screen.getByTestId('clipwizard-ownvoice-remove'));
    expect(store.get(clipWizardOwnVoiceAtom)).toBeNull();
  });

  it('does not send a file over the size limit', async () => {
    mount();
    pick(audio(1024 * 1024 + 1));
    expect(await screen.findByText(/com_clipwizard_own_too_big/)).toBeTruthy();
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('shows the server refusal as a safe message', async () => {
    mockUpload.mockImplementation((_vars, options) =>
      options.onError({ response: { data: { error: { code: 'invalid_audio' } } } }),
    );
    const store = mount();
    pick(audio());
    const notice = await screen.findByTestId('clipwizard-error');
    expect(notice.getAttribute('data-code')).toBe('invalid_audio');
    expect(store.get(clipWizardOwnVoiceAtom)).toBeNull();
  });

  it('taps the current audio time as a scene start, sorted, and clears them', async () => {
    mockUpload.mockImplementation((_vars, options) =>
      options.onSuccess({ fileId: 'file-1', mime: 'audio/mpeg', durationSec: 20 }),
    );
    const store = mount();
    pick(audio());
    const player = (await screen.findByLabelText('com_clipwizard_own_preview')) as HTMLAudioElement;
    for (const at of [12.34, 5]) {
      Object.defineProperty(player, 'currentTime', { value: at, configurable: true });
      fireEvent.click(screen.getByTestId('clipwizard-ownvoice-mark'));
    }
    expect(store.get(clipWizardOwnVoiceAtom)?.markers).toEqual([5, 12.3]);
    expect(screen.getByText('com_clipwizard_own_markers_set')).toBeTruthy();
    fireEvent.click(screen.getByTestId('clipwizard-ownvoice-markers-clear'));
    expect(store.get(clipWizardOwnVoiceAtom)?.markers).toEqual([]);
    expect(screen.getByText('com_clipwizard_own_approx')).toBeTruthy();
  });

  it('hides the record button where the browser cannot record', () => {
    mount();
    expect(screen.queryByTestId('clipwizard-ownvoice-record')).toBeNull();
  });
});
