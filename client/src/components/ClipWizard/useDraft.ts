import { useEffect, useRef } from 'react';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import type { TClipWizardConfigResponse } from 'librechat-data-provider';
import type { ClipWizardStoryboardState } from '~/store/clipWizard';
import {
  clipWizardCheckedAtom,
  clipWizardDraftFailureAtom,
  clipWizardDraftingAtom,
  clipWizardImagesAtom,
  clipWizardModeAtom,
  clipWizardModelIdAtom,
  clipWizardMusicAtom,
  clipWizardMusicVolumeAtom,
  clipWizardMusicDuckAtom,
  clipWizardProjectAtom,
  clipWizardVoiceIdAtom,
  clipWizardToneIdAtom,
  projectSettingsOf,
  clipWizardScriptAtom,
  clipWizardScriptResultAtom,
  clipWizardSettingsAtom,
  clipWizardSettingsConfirmedAtom,
  clipWizardStepAtom,
  clipWizardStoryboardAtom,
  clipWizardTopicAtom,
  draftDurationSettings,
} from '~/store/clipWizard';
import { clipWizardErrorCode, clipWizardScriptLimits } from './errors';
import { useDraftClipWizardMutation, useSaveClipProjectMutation } from '~/data-provider';
import { useClipWizardModel } from './Model';

/**
 * Writes the storyboard with the model from what the wizard holds in its atoms. The result lands
 * in the atoms, not in a step's own state, so leaving the step (wizard Back, browser Back) while the
 * model works loses nothing.
 */
export function useClipWizardDraft(config: TClipWizardConfigResponse): {
  write: (part?: number) => void;
  drafting: boolean;
  canWrite: boolean;
  tooShort: boolean;
  topicTooLong: boolean;
} {
  const mode = useAtomValue(clipWizardModeAtom);
  const topic = useAtomValue(clipWizardTopicAtom);
  const script = useAtomValue(clipWizardScriptAtom);
  const settings = useAtomValue(clipWizardSettingsAtom);
  const voiceId = useAtomValue(clipWizardVoiceIdAtom);
  const toneId = useAtomValue(clipWizardToneIdAtom);
  const images = useAtomValue(clipWizardImagesAtom);
  const drafting = useAtomValue(clipWizardDraftingAtom);
  const setDrafting = useSetAtom(clipWizardDraftingAtom);
  const setFailure = useSetAtom(clipWizardDraftFailureAtom);
  const setConfirmed = useSetAtom(clipWizardSettingsConfirmedAtom);
  const setStoryboard = useSetAtom(clipWizardStoryboardAtom);
  const setScriptResult = useSetAtom(clipWizardScriptResultAtom);
  const setChecked = useSetAtom(clipWizardCheckedAtom);
  const setStep = useSetAtom(clipWizardStepAtom);
  const [modelId] = useClipWizardModel(config);
  const draft = useDraftClipWizardMutation({
    onSuccess: (result) => {
      setDrafting(false);
      setFailure(null);
      setChecked(null);
      setStoryboard(result.storyboard as ClipWizardStoryboardState);
      setScriptResult(result.script ?? null);
      /** Only move the user on from the steps before the storyboard; they may be somewhere else now */
      setStep((current) =>
        current === 'topic' || current === 'settings' ? 'storyboard' : current,
      );
    },
    onError: (err) => {
      setDrafting(false);
      const code = clipWizardErrorCode(err);
      const tooLong = code === 'script_too_long' ? clipWizardScriptLimits(err) : null;
      setFailure({ code: tooLong ? null : code, tooLong });
      /** The split offer lives on the topic step, next to the text it is about */
      if (tooLong) {
        setStep('topic');
      }
    },
  });

  const isScript = mode === 'script';
  const input = (isScript ? script : topic).trim();
  const tooShort = input.length < 3;
  const topicTooLong = !isScript && input.length > config.limits.maxChatChars;
  const canWrite = !tooShort && !topicTooLong && !!modelId && !drafting && !draft.isLoading;

  const write = (part?: number): void => {
    if (!canWrite) {
      return;
    }
    setConfirmed(true);
    setFailure(null);
    setDrafting(true);
    draft.mutate({
      topic: input,
      ...(isScript ? { mode: 'script' as const } : {}),
      ...(isScript && part != null ? { part } : {}),
      settings: {
        aspectRatio: settings.aspectRatio,
        ...draftDurationSettings(settings, config.duration?.auto !== false),
        ...(toneId && voiceId ? { toneId } : {}),
      },
      modelId,
      images,
    });
  };

  return {
    write,
    drafting: drafting || draft.isLoading === true,
    canWrite,
    tooShort,
    topicTooLong,
  };
}

/** How long after the last change the open project is saved, in milliseconds. */
export const PROJECT_AUTOSAVE_MS = 1_200;

/**
 * Saves the open project's settings and the storyboard of the part on screen shortly after each
 * change. Each save is made from the version the editor holds: if the project was saved from
 * elsewhere meanwhile the save is refused and nothing is overwritten (status `conflict`).
 */
export function useClipProjectAutosave(): void {
  const [project, setProject] = useAtom(clipWizardProjectAtom);
  const settings = useAtomValue(clipWizardSettingsAtom);
  const voiceId = useAtomValue(clipWizardVoiceIdAtom);
  const toneId = useAtomValue(clipWizardToneIdAtom);
  const music = useAtomValue(clipWizardMusicAtom);
  const musicVolume = useAtomValue(clipWizardMusicVolumeAtom);
  const musicDuck = useAtomValue(clipWizardMusicDuckAtom);
  const modelId = useAtomValue(clipWizardModelIdAtom);
  const images = useAtomValue(clipWizardImagesAtom);
  const storyboard = useAtomValue(clipWizardStoryboardAtom);
  const save = useSaveClipProjectMutation();
  const saved = useRef<{ token: number; key: string } | null>(null);
  const latest = useRef(project);
  latest.current = project;

  const body = projectSettingsOf(settings, voiceId, music, modelId, images, toneId, musicVolume, musicDuck);
  const key = JSON.stringify({ body, storyboard, part: project?.part });
  const token = project?.token;
  const status = project?.status;

  useEffect(() => {
    if (token == null || status === 'conflict') {
      saved.current = null;
      return;
    }
    /** The first pass after a load only records what was loaded */
    if (saved.current?.token !== token) {
      saved.current = { token, key };
      return;
    }
    if (saved.current.key === key) {
      return;
    }
    setProject((current) => (current ? { ...current, status: 'dirty' } : current));
    let timer: ReturnType<typeof setTimeout>;
    const run = (): void => {
      const now = latest.current;
      if (!now || now.token !== token) {
        return;
      }
      /** A save is on its way: wait for its new version instead of racing it */
      if (now.status === 'saving') {
        timer = setTimeout(run, 300);
        return;
      }
      setProject((current) => (current ? { ...current, status: 'saving' } : current));
      save.mutate(
        {
          id: now.id,
          payload: {
            version: now.version,
            settings: body,
            ...(storyboard ? { part: { index: now.part, storyboard } } : {}),
          },
        },
        {
          onSuccess: (result) => {
            saved.current = { token, key };
            setProject((current) =>
              current && current.token === token
                ? { ...current, version: result.project.version, status: 'saved' }
                : current,
            );
          },
          onError: (error) =>
            setProject((current) =>
              current && current.token === token
                ? {
                    ...current,
                    status:
                      clipWizardErrorCode(error) === 'version_conflict' ? 'conflict' : 'error',
                  }
                : current,
            ),
        },
      );
    };
    timer = setTimeout(run, PROJECT_AUTOSAVE_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, token, status === 'conflict']);
}
