import { useAtomValue, useSetAtom } from 'jotai';
import type { TClipWizardConfigResponse } from 'librechat-data-provider';
import type { ClipWizardStoryboardState } from '~/store/clipWizard';
import {
  clipWizardCheckedAtom,
  clipWizardDraftFailureAtom,
  clipWizardDraftingAtom,
  clipWizardImagesAtom,
  clipWizardModeAtom,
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
import { useDraftClipWizardMutation } from '~/data-provider';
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
      setStep((current) => (current === 'topic' || current === 'settings' ? 'storyboard' : current));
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
      },
      modelId,
      images,
    });
  };

  return { write, drafting: drafting || draft.isLoading === true, canWrite, tooShort, topicTooLong };
}
