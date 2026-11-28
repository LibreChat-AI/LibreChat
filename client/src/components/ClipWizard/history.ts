import { useEffect, useRef } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { useSearchParams } from 'react-router-dom';
import type { ClipWizardStep } from '~/store/clipWizard';
import {
  CLIP_WIZARD_STEPS,
  clipWizardCheckedAtom,
  clipWizardJobIdAtom,
  clipWizardStepAtom,
  clipWizardStoryboardAtom,
} from '~/store/clipWizard';

const PARAM = 'step';

const parseStep = (value: string | null): ClipWizardStep | null =>
  CLIP_WIZARD_STEPS.find((step) => step === value) ?? null;

/**
 * The step the wizard can really show for a step named in the address (browser Back or Forward,
 * a reload, a shared link): the storyboard steps need a storyboard, the last two a checked one or
 * a started render. Anything else falls back to the nearest step that works.
 */
export function reachableClipWizardStep(
  step: ClipWizardStep,
  have: { storyboard: boolean; checked: boolean; job: boolean },
): ClipWizardStep {
  if (step === 'topic' || step === 'settings') {
    return step;
  }
  if (!have.storyboard) {
    return 'topic';
  }
  if (step === 'storyboard') {
    return step;
  }
  if (step === 'render' && have.job) {
    return step;
  }
  return have.checked ? step : 'storyboard';
}

/**
 * Keeps the step in the address (`?step=`) with one history entry per step, so the browser's Back
 * and Forward move between steps instead of leaving the wizard, and the data the user entered
 * stays in the wizard's atoms. The step atom stays the source of truth for the screen.
 */
export function useClipWizardHistory(): void {
  const [params, setParams] = useSearchParams();
  const [step, setStep] = useAtom(clipWizardStepAtom);
  const storyboard = useAtomValue(clipWizardStoryboardAtom);
  const checked = useAtomValue(clipWizardCheckedAtom);
  const jobId = useAtomValue(clipWizardJobIdAtom);
  const urlStep = parseStep(params.get(PARAM));
  const first = useRef(true);
  const latest = useRef({ step, storyboard, checked, jobId });
  latest.current = { step, storyboard, checked, jobId };

  const write = (next: ClipWizardStep, replace: boolean) =>
    setParams(
      (prev) => {
        const out = new URLSearchParams(prev);
        out.set(PARAM, next);
        return out;
      },
      { replace },
    );

  /** The address changed (Back, Forward, reload, link): show that step if it can be shown. */
  useEffect(() => {
    if (urlStep == null) {
      return;
    }
    const now = latest.current;
    const target = reachableClipWizardStep(urlStep, {
      storyboard: now.storyboard != null,
      checked: now.checked?.storyboard === now.storyboard && now.storyboard != null,
      job: now.jobId != null,
    });
    if (target !== now.step) {
      setStep(target);
    }
    if (target !== urlStep) {
      write(target, true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [urlStep]);

  /** The user moved with the wizard's own buttons: add one history entry. */
  useEffect(() => {
    if (first.current) {
      /** First render: an address with a step is handled above; a bare one gets the current step */
      first.current = false;
      if (urlStep == null) {
        write(step, true);
      }
      return;
    }
    if (step !== urlStep) {
      write(step, false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step]);
}
