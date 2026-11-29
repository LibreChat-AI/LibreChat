import { Provider, createStore } from 'jotai';
import { act, fireEvent, render, screen } from '@testing-library/react';
import {
  clipWizardMusicAtom,
  clipWizardMusicDuckAtom,
  clipWizardMusicVolumeAtom,
} from '~/store/clipWizard';
import { wizardConfig as config } from 'test/clipwizard';
import Music from '../Music';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key} ${JSON.stringify(values)}` : key,
}));

const play = jest.fn(() => Promise.resolve());
const pause = jest.fn();
const AudioMock = jest.fn(() => ({ play, pause, addEventListener: jest.fn() }));

function setup(cfg: typeof config = config) {
  const store = createStore();
  const view = render(
    <Provider store={store}>
      <Music config={cfg} />
    </Provider>,
  );
  return { store, view };
}

describe('ClipWizard Music', () => {
  beforeEach(() => {
    play.mockClear();
    pause.mockClear();
    AudioMock.mockClear();
    (globalThis as unknown as { Audio: unknown }).Audio = AudioMock;
  });

  it('renders nothing when the server lists no tracks', () => {
    const { view } = setup({ ...config, music: [] });
    expect(view.container).toBeEmptyDOMElement();
  });

  it('keeps the draft choice by default and picks a track', () => {
    const { store } = setup();
    expect(store.get(clipWizardMusicAtom)).toBe('');
    fireEvent.click(screen.getByLabelText('com_clipwizard_music_lofi'));
    expect(store.get(clipWizardMusicAtom)).toBe('lofi');
    fireEvent.click(screen.getByLabelText('com_clipwizard_music_none'));
    expect(store.get(clipWizardMusicAtom)).toBe('none');
  });

  it('plays the static sample, stops it on a second press and switches between samples', () => {
    setup();
    const lofi = () =>
      screen.getByRole('button', { name: /com_clipwizard_(music_play|music_stop) .*lofi/i });
    fireEvent.click(screen.getByRole('button', { name: /music_play.*ambient/i }));
    expect(AudioMock).toHaveBeenCalledWith('/assets/clip-music/ambient.mp3');
    expect(play).toHaveBeenCalledTimes(1);
    fireEvent.click(lofi());
    expect(AudioMock).toHaveBeenLastCalledWith('/assets/clip-music/lofi.mp3');
    expect(pause).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: /music_stop.*lofi/i }));
    expect(pause).toHaveBeenCalledTimes(2);
  });

  it('sets the music volume once a track is picked and hides it for no music', () => {
    const { store } = setup();
    expect(screen.queryByTestId('clipwizard-music-volume')).toBeNull();
    act(() => store.set(clipWizardMusicAtom, 'lofi'));
    const slider = screen.getByTestId('clipwizard-music-volume');
    fireEvent.change(slider, { target: { value: '40' } });
    expect(store.get(clipWizardMusicVolumeAtom)).toBe(0.4);
  });

  it('sets the ducking depth next to the volume once a track is picked', () => {
    const { store } = setup();
    expect(screen.queryByTestId('clipwizard-music-duck')).toBeNull();
    act(() => store.set(clipWizardMusicAtom, 'lofi'));
    fireEvent.change(screen.getByTestId('clipwizard-music-duck'), { target: { value: '50' } });
    expect(store.get(clipWizardMusicDuckAtom)).toBe(0.5);
  });

  it('shows each track\'s category from the manifest', () => {
    setup({ ...config, musicCategories: { ambient: 'calm', lofi: 'relaxed' } });
    expect(screen.getByTestId('clipwizard-music-category-lofi')).toHaveTextContent(
      'com_clipwizard_music_cat_relaxed',
    );
    expect(screen.getByTestId('clipwizard-music-category-ambient')).toHaveTextContent(
      'com_clipwizard_music_cat_calm',
    );
  });
});
