import { Provider, createStore } from 'jotai';
import { act, render } from '@testing-library/react';
import {
  clipWizardProjectAtom,
  clipWizardSettingsAtom,
  clipWizardStoryboardAtom,
} from '~/store/clipWizard';
import { PROJECT_AUTOSAVE_MS, useClipProjectAutosave } from '../useDraft';

const mockSave = jest.fn();
jest.mock('~/data-provider', () => ({
  useDraftClipWizardMutation: () => ({ mutate: jest.fn(), isLoading: false }),
  useSaveClipProjectMutation: () => ({ mutate: mockSave }),
}));
jest.mock('../Model', () => ({ useClipWizardModel: () => ['fast', jest.fn()] }));

function Probe() {
  useClipProjectAutosave();
  return null;
}

const open = (store: ReturnType<typeof createStore>) =>
  store.set(clipWizardProjectAtom, { id: 'p1', part: 2, version: 3, token: 1, status: 'saved' });

function mount() {
  const store = createStore();
  open(store);
  render(
    <Provider store={store}>
      <Probe />
    </Provider>,
  );
  return store;
}

describe('ClipWizard project autosave', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockSave.mockReset();
  });
  afterEach(() => jest.useRealTimers());

  it('does not save what was just loaded', () => {
    mount();
    act(() => {
      jest.advanceTimersByTime(PROJECT_AUTOSAVE_MS * 3);
    });
    expect(mockSave).not.toHaveBeenCalled();
  });

  it('saves the part on screen from the held version after a change, once', () => {
    const store = mount();
    act(() => {
      store.set(clipWizardStoryboardAtom, { scenes: [{ type: 'hook' }] });
      store.set(clipWizardStoryboardAtom, { scenes: [{ type: 'hook' }, { type: 'stat' }] });
    });
    expect(store.get(clipWizardProjectAtom)?.status).toBe('dirty');
    act(() => {
      jest.advanceTimersByTime(PROJECT_AUTOSAVE_MS);
    });
    expect(mockSave).toHaveBeenCalledTimes(1);
    const [vars, callbacks] = mockSave.mock.calls[0];
    expect(vars.id).toBe('p1');
    expect(vars.payload.version).toBe(3);
    expect(vars.payload.part).toEqual({
      index: 2,
      storyboard: { scenes: [{ type: 'hook' }, { type: 'stat' }] },
    });
    act(() => callbacks.onSuccess({ project: { version: 4 } }));
    expect(store.get(clipWizardProjectAtom)).toMatchObject({ version: 4, status: 'saved' });
  });

  it('saves shared settings without a part when there is no storyboard', () => {
    const store = mount();
    act(() => {
      store.set(clipWizardSettingsAtom, {
        aspectRatio: '1:1',
        targetDurationSec: 30,
        durationMode: 'auto',
      });
    });
    act(() => {
      jest.advanceTimersByTime(PROJECT_AUTOSAVE_MS);
    });
    expect(mockSave.mock.calls[0][0].payload.settings.aspectRatio).toBe('1:1');
    expect(mockSave.mock.calls[0][0].payload.part).toBeUndefined();
  });

  it('marks a version conflict and stops saving', () => {
    const store = mount();
    act(() => {
      store.set(clipWizardStoryboardAtom, { scenes: [] });
    });
    act(() => {
      jest.advanceTimersByTime(PROJECT_AUTOSAVE_MS);
    });
    act(() =>
      mockSave.mock.calls[0][1].onError({
        response: { data: { error: { code: 'version_conflict' } } },
      }),
    );
    expect(store.get(clipWizardProjectAtom)?.status).toBe('conflict');
    act(() => {
      store.set(clipWizardStoryboardAtom, { scenes: [{ type: 'hook' }] });
    });
    act(() => {
      jest.advanceTimersByTime(PROJECT_AUTOSAVE_MS * 2);
    });
    expect(mockSave).toHaveBeenCalledTimes(1);
  });
});
