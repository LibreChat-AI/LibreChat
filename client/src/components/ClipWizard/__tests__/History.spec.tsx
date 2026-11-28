import { Provider, createStore } from 'jotai';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { act, render } from '@testing-library/react';
import {
  clipWizardCheckedAtom,
  clipWizardStepAtom,
  clipWizardStoryboardAtom,
} from '~/store/clipWizard';
import { reachableClipWizardStep, useClipWizardHistory } from '../history';

const have = { storyboard: true, checked: true, job: false };

describe('reachableClipWizardStep', () => {
  it('always allows topic and settings', () => {
    const none = { storyboard: false, checked: false, job: false };
    expect(reachableClipWizardStep('topic', none)).toBe('topic');
    expect(reachableClipWizardStep('settings', none)).toBe('settings');
  });

  it('needs a storyboard for the later steps and a check for preview and render', () => {
    expect(reachableClipWizardStep('storyboard', { ...have, storyboard: false })).toBe('topic');
    expect(reachableClipWizardStep('storyboard', { ...have, checked: false })).toBe('storyboard');
    expect(reachableClipWizardStep('preview', { ...have, checked: false })).toBe('storyboard');
    expect(reachableClipWizardStep('render', have)).toBe('render');
    expect(reachableClipWizardStep('render', { ...have, checked: false, job: true })).toBe(
      'render',
    );
  });
});

let nav: ReturnType<typeof useNavigate>;
let where: string;
function Probe() {
  useClipWizardHistory();
  nav = useNavigate();
  const location = useLocation();
  where = location.search;
  return null;
}

function mount(entries: string[], seed?: (store: ReturnType<typeof createStore>) => void) {
  const store = createStore();
  seed?.(store);
  render(
    <Provider store={store}>
      <MemoryRouter initialEntries={entries}>
        <Probe />
      </MemoryRouter>
    </Provider>,
  );
  return store;
}

describe('useClipWizardHistory', () => {
  it('writes the current step into the address', () => {
    mount(['/clip']);
    expect(where).toBe('?step=topic');
  });

  it('adds a history entry per step and follows browser Back and Forward', () => {
    const store = mount(['/clip']);
    act(() => store.set(clipWizardStepAtom, 'settings'));
    expect(where).toBe('?step=settings');
    act(() => nav(-1));
    expect(where).toBe('?step=topic');
    expect(store.get(clipWizardStepAtom)).toBe('topic');
    act(() => nav(1));
    expect(store.get(clipWizardStepAtom)).toBe('settings');
  });

  it('keeps the data when going back and forth', () => {
    const sb = { scenes: [{ type: 'hook' }] };
    const store = mount(['/clip'], (s) => {
      s.set(clipWizardStoryboardAtom, sb);
      s.set(clipWizardStepAtom, 'storyboard');
    });
    act(() => store.set(clipWizardStepAtom, 'settings'));
    act(() => nav(-1));
    expect(store.get(clipWizardStepAtom)).toBe('storyboard');
    expect(store.get(clipWizardStoryboardAtom)).toBe(sb);
  });

  it('does not show a step that cannot work (a link to the render step with nothing made)', () => {
    const store = mount(['/clip?step=render']);
    expect(store.get(clipWizardStepAtom)).toBe('topic');
    expect(where).toBe('?step=topic');
  });

  it('falls back to the storyboard when forward leads to an unchecked preview', () => {
    const sb = { scenes: [{ type: 'hook' }] };
    const store = mount(['/clip?step=preview'], (s) => {
      s.set(clipWizardStoryboardAtom, sb);
      s.set(clipWizardCheckedAtom, null);
    });
    expect(store.get(clipWizardStepAtom)).toBe('storyboard');
  });
});
