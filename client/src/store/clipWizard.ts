import { atom } from 'jotai';
import type {
  TClipWizardEditTarget,
  TClipWizardEstimateResponse,
  TClipWizardImages,
  TClipWizardPreviewResponse,
  TClipWizardErrorCode,
  TClipWizardScriptLimits,
  TClipWizardScriptResult,
} from 'librechat-data-provider';

export const CLIP_WIZARD_STEPS = ['topic', 'settings', 'storyboard', 'preview', 'render'] as const;
export type ClipWizardStep = (typeof CLIP_WIZARD_STEPS)[number];

export type ClipWizardAspect = '9:16' | '4:5' | '1:1' | '16:9';

export interface ClipWizardSettingsState {
  aspectRatio: ClipWizardAspect;
  /** Target length the drafting step (phase 2b) aims for; the storyboard's scenes set the real one */
  targetDurationSec: number;
  /** `auto`: the AI picks the length from the content; `manual`: `targetDurationSec` is sent */
  durationMode: 'auto' | 'manual';
}

/** The storyboard as the clip tool takes it: a title, a theme and scenes with narration. */
export type ClipWizardStoryboardState = Record<string, unknown> & {
  scenes: Array<Record<string, unknown>>;
};

export const DEFAULT_CLIP_WIZARD_SETTINGS: ClipWizardSettingsState = {
  aspectRatio: '9:16',
  targetDurationSec: 30,
  durationMode: 'auto',
};

/** The length the server is told: nothing in auto mode, so the AI picks it from the content. */
export function draftDurationSettings(
  settings: ClipWizardSettingsState,
  autoAllowed = true,
): { targetDurationSec?: number } {
  return settings.durationMode === 'auto' && autoAllowed
    ? {}
    : { targetDurationSec: settings.targetDurationSec };
}

export const clipWizardStepAtom = atom<ClipWizardStep>('topic');
export const clipWizardTopicAtom = atom('');
/** `topic`: a subject to write about; `script`: the user's own text, kept as written */
export const clipWizardModeAtom = atom<'topic' | 'script'>('topic');
/** The user's own script, kept apart from the topic so switching tabs loses nothing */
export const clipWizardScriptAtom = atom('');
/** What became of the pasted script in the last draft, so the storyboard step can show what was kept */
export const clipWizardScriptResultAtom = atom<TClipWizardScriptResult | null>(null);
export const clipWizardSettingsAtom = atom<ClipWizardSettingsState>(DEFAULT_CLIP_WIZARD_SETTINGS);
/**
 * True once the user has been through the settings step (aspect ratio, length, voice, style), so
 * the AI never drafts with settings they have not seen.
 */
export const clipWizardSettingsConfirmedAtom = atom(false);
/** A draft is being written; kept here so it survives leaving and re-entering a step */
export const clipWizardDraftingAtom = atom(false);
/** Why the last draft failed, shown on whichever step the user is on */
export const clipWizardDraftFailureAtom = atom<{
  code: TClipWizardErrorCode | null;
  tooLong: TClipWizardScriptLimits | null;
} | null>(null);
export const clipWizardStoryboardAtom = atom<ClipWizardStoryboardState | null>(null);
/** A catalogue voice id; empty renders without narration */
export const clipWizardVoiceIdAtom = atom('');
/**
 * The user's own narration, saved on the server as their file. When set it replaces the catalogue
 * voice: the clip plays this audio, scene lengths follow it and no speech is made or charged.
 */
export const clipWizardOwnVoiceAtom = atom<{
  fileId: string;
  durationSec: number;
  /** Seconds where each scene after the first starts, tapped while the audio plays */
  markers?: number[];
} | null>(null);
/** Background music: empty keeps the storyboard's own choice, `none` turns it off, else a bundled track id */
export const clipWizardMusicAtom = atom('');
/** The model the user picked to write and edit the storyboard; empty uses the server's default */
export const clipWizardModelIdAtom = atom('');

/** Where AI images come from, the image model and the user's own spending cap (credits) */
export const DEFAULT_CLIP_WIZARD_IMAGES: TClipWizardImages = { source: 'builtin' };
export const clipWizardImagesAtom = atom<TClipWizardImages>(DEFAULT_CLIP_WIZARD_IMAGES);

/** Where each scene's picture comes from (svg, ai or upload), kept across step switches */
export const clipWizardSceneImageKindAtom = atom<Record<number, 'svg' | 'ai' | 'upload'>>({});
/** The picture description typed (or written on request) for each scene; empty until the user acts */
export const clipWizardSceneImagePromptAtom = atom<Record<number, string>>({});

/** The AI edit prompt box that is open: what it targets and what the user has typed so far */
export const clipWizardAiEditAtom = atom<{
  target: TClipWizardEditTarget;
  instruction: string;
} | null>(null);

/**
 * The last AI change. It can be undone only while the storyboard on screen is still `after`; any
 * manual edit makes a new object and hides the undo.
 */
export const clipWizardAiUndoAtom = atom<{
  before: ClipWizardStoryboardState;
  after: ClipWizardStoryboardState;
  reply: string;
} | null>(null);

/**
 * The storyboard object the server last approved. A storyboard counts as checked only while it
 * is still this very object, so any edit (which makes a new object) needs a new check.
 */
export const clipWizardCheckedAtom = atom<{
  storyboard: ClipWizardStoryboardState;
  scenes: number;
  durationSec: number;
} | null>(null);

/** The last cost estimate with what it was made for, so a change of voice or images makes it stale */
export const clipWizardEstimateAtom = atom<{
  storyboard: ClipWizardStoryboardState;
  key: string;
  result: Extract<TClipWizardEstimateResponse, { ok: true }>;
} | null>(null);
/** The last preview with what it was made for, so an edit or a changed setting makes it stale */
export const clipWizardPreviewAtom = atom<{
  storyboard: ClipWizardStoryboardState;
  key: string;
  result: TClipWizardPreviewResponse;
} | null>(null);
export const clipWizardJobIdAtom = atom<string | null>(null);

/** Back to a blank wizard. */
export const resetClipWizardAtom = atom(null, (_get, set) => {
  set(clipWizardStepAtom, 'topic');
  set(clipWizardTopicAtom, '');
  set(clipWizardModeAtom, 'topic');
  set(clipWizardScriptAtom, '');
  set(clipWizardScriptResultAtom, null);
  set(clipWizardSettingsAtom, DEFAULT_CLIP_WIZARD_SETTINGS);
  set(clipWizardSettingsConfirmedAtom, false);
  set(clipWizardDraftingAtom, false);
  set(clipWizardDraftFailureAtom, null);
  set(clipWizardStoryboardAtom, null);
  set(clipWizardVoiceIdAtom, '');
  set(clipWizardOwnVoiceAtom, null);
  set(clipWizardMusicAtom, '');
  set(clipWizardModelIdAtom, '');
  set(clipWizardImagesAtom, DEFAULT_CLIP_WIZARD_IMAGES);
  set(clipWizardAiEditAtom, null);
  set(clipWizardSceneImageKindAtom, {});
  set(clipWizardSceneImagePromptAtom, {});
  set(clipWizardAiUndoAtom, null);
  set(clipWizardCheckedAtom, null);
  set(clipWizardEstimateAtom, null);
  set(clipWizardPreviewAtom, null);
  set(clipWizardJobIdAtom, null);
});
