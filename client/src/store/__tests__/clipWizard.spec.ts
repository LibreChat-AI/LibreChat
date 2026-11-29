import { createStore } from 'jotai';
import {
  clipWizardJobIdAtom,
  clipWizardAiEditAtom,
  clipWizardAiUndoAtom,
  clipWizardEstimateAtom,
  clipWizardImagesAtom,
  clipWizardModelIdAtom,
  clipWizardMusicAtom,
  clipWizardSettingsConfirmedAtom,
  clipWizardSettingsAtom,
  clipWizardStepAtom,
  clipWizardStoryboardAtom,
  clipWizardTopicAtom,
  clipWizardVoiceIdAtom,
  DEFAULT_CLIP_WIZARD_SETTINGS,
  resetClipWizardAtom,
} from '../clipWizard';

describe('clip wizard store', () => {
  it('starts on the topic step with defaults', () => {
    const store = createStore();
    expect(store.get(clipWizardStepAtom)).toBe('topic');
    expect(store.get(clipWizardSettingsAtom)).toEqual(DEFAULT_CLIP_WIZARD_SETTINGS);
    expect(store.get(clipWizardStoryboardAtom)).toBeNull();
    expect(store.get(clipWizardJobIdAtom)).toBeNull();
  });

  it('reset clears every field', () => {
    const store = createStore();
    store.set(clipWizardStepAtom, 'render');
    store.set(clipWizardTopicAtom, 'solar');
    store.set(clipWizardSettingsAtom, { aspectRatio: '16:9', targetDurationSec: 60, durationMode: 'manual' });
    store.set(clipWizardStoryboardAtom, { title: 't', scenes: [{ type: 'hook' }] });
    store.set(clipWizardVoiceIdAtom, 'eleven-sarah');
    store.set(clipWizardMusicAtom, 'lofi');
    store.set(clipWizardModelIdAtom, 'some-model');
    store.set(clipWizardImagesAtom, { source: 'openrouter', modelId: 'm', maxCredits: 5 });
    store.set(clipWizardAiEditAtom, { target: { kind: 'storyboard' }, instruction: 'hi' });
    store.set(clipWizardAiUndoAtom, { before: { scenes: [] }, after: { scenes: [] }, reply: 'r' });
    store.set(clipWizardJobIdAtom, 'job-1');
    store.set(clipWizardSettingsConfirmedAtom, true);
    store.set(resetClipWizardAtom);
    expect(store.get(clipWizardStepAtom)).toBe('topic');
    expect(store.get(clipWizardTopicAtom)).toBe('');
    expect(store.get(clipWizardSettingsAtom)).toEqual(DEFAULT_CLIP_WIZARD_SETTINGS);
    expect(store.get(clipWizardStoryboardAtom)).toBeNull();
    expect(store.get(clipWizardVoiceIdAtom)).toBe('');
    expect(store.get(clipWizardMusicAtom)).toBe('');
    expect(store.get(clipWizardModelIdAtom)).toBe('');
    expect(store.get(clipWizardImagesAtom)).toEqual({ source: 'builtin' });
    expect(store.get(clipWizardAiEditAtom)).toBeNull();
    expect(store.get(clipWizardAiUndoAtom)).toBeNull();
    expect(store.get(clipWizardEstimateAtom)).toBeNull();
    expect(store.get(clipWizardJobIdAtom)).toBeNull();
    expect(store.get(clipWizardSettingsConfirmedAtom)).toBe(false);
  });
});
