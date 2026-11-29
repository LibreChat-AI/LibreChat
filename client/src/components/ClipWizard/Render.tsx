import { useState } from 'react';
import { Button, Spinner } from '@librechat/client';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import type {
  TClipWizardErrorCode,
  TClipWizardIssue,
  TClipWizardRenderRequest,
} from 'librechat-data-provider';
import {
  clipWizardImagesAtom,
  clipWizardJobIdAtom,
  clipWizardMusicAtom,
  clipWizardMusicVolumeAtom,
  clipWizardMusicDuckAtom,
  clipWizardOwnVoiceAtom,
  clipWizardProjectAtom,
  clipWizardSettingsAtom,
  clipWizardStepAtom,
  clipWizardStoryboardAtom,
  clipWizardEstimateAtom,
  clipWizardEstimateKey,
  clipWizardToneIdAtom,
  clipWizardVoiceIdAtom,
  resetClipWizardAtom,
} from '~/store/clipWizard';
import { clipWizardErrorCode, clipWizardErrorIssues } from './errors';
import MediaJob from '~/components/Chat/Messages/Content/MediaJob';
import { useStartClipRenderMutation } from '~/data-provider';
import { useLocalize } from '~/hooks';
import Notice from './Notice';

/** Starts the render (credit is held first on the server) and then follows the job's card. */
export default function Render() {
  const localize = useLocalize();
  const storyboard = useAtomValue(clipWizardStoryboardAtom);
  const settings = useAtomValue(clipWizardSettingsAtom);
  const voiceId = useAtomValue(clipWizardVoiceIdAtom);
  const toneId = useAtomValue(clipWizardToneIdAtom);
  const ownVoice = useAtomValue(clipWizardOwnVoiceAtom);
  const estimated = useAtomValue(clipWizardEstimateAtom);
  const images = useAtomValue(clipWizardImagesAtom);
  const music = useAtomValue(clipWizardMusicAtom);
  const musicVolume = useAtomValue(clipWizardMusicVolumeAtom);
  const musicDuck = useAtomValue(clipWizardMusicDuckAtom);
  const project = useAtomValue(clipWizardProjectAtom);
  const [jobId, setJobId] = useAtom(clipWizardJobIdAtom);
  const setStep = useSetAtom(clipWizardStepAtom);
  const reset = useSetAtom(resetClipWizardAtom);
  const render = useStartClipRenderMutation();
  const [error, setError] = useState<TClipWizardErrorCode | null>(null);
  const [issues, setIssues] = useState<TClipWizardIssue[]>([]);

  /** The cost shown is the one made for exactly this storyboard, voice, tone and images */
  const fresh =
    estimated &&
    estimated.storyboard === storyboard &&
    estimated.key ===
      clipWizardEstimateKey(ownVoice ? `own:${ownVoice.fileId}` : voiceId, toneId, images)
      ? estimated.result
      : null;

  const start = () => {
    if (!storyboard) {
      return;
    }
    setError(null);
    setIssues([]);
    render.mutate(
      {
        storyboard,
        settings: {
          aspectRatio: settings.aspectRatio,
          ...(ownVoice
            ? {
                ownVoice: {
                  fileId: ownVoice.fileId,
                  ...(ownVoice.markers?.length ? { markers: ownVoice.markers } : {}),
                },
              }
            : voiceId
              ? { voiceId, ...(toneId ? { toneId } : {}) }
              : {}),
          ...(images.source !== 'builtin' ? { images } : {}),
          ...(music ? { music: music as TClipWizardRenderRequest['settings']['music'] } : {}),
          ...(music && music !== 'none' && musicVolume != null ? { musicVolume } : {}),
          ...(music && music !== 'none' && musicDuck != null ? { musicDuck } : {}),
        },
        ...(project ? { project: { id: project.id, part: project.part } } : {}),
      },
      {
        onSuccess: (result) => setJobId(result.jobId),
        onError: (err) => {
          setError(clipWizardErrorCode(err));
          setIssues(clipWizardErrorIssues(err));
        },
      },
    );
  };

  return (
    <section className="flex flex-col gap-4" aria-labelledby="clipwizard-render-title">
      <h2 id="clipwizard-render-title" className="text-lg font-semibold">
        {localize('com_clipwizard_step_render')}
      </h2>
      {jobId ? (
        <>
          <MediaJob jobId={jobId} />
          <div>
            <Button variant="outline" onClick={() => reset()}>
              {localize('com_clipwizard_new')}
            </Button>
          </div>
        </>
      ) : (
        <>
          <p className="text-text-secondary text-sm">{localize('com_clipwizard_render_hint')}</p>
          {fresh ? (
            <p className="text-sm font-medium" data-testid="clipwizard-render-cost">
              {localize('com_clipwizard_render_cost', { 0: fresh.totalCredits })}
            </p>
          ) : (
            <p
              role="status"
              className="text-text-secondary text-xs"
              data-testid="clipwizard-render-cost-stale"
            >
              {localize('com_clipwizard_render_cost_stale')}
            </p>
          )}
          {error ? <Notice code={error} /> : null}
          {issues.length > 0 ? (
            <ul className="text-text-destructive text-xs">
              {issues.map((issue) => (
                <li key={`${issue.field}:${issue.message}`}>
                  {issue.field}: {issue.message}
                </li>
              ))}
            </ul>
          ) : null}
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => setStep('preview')}>
              {localize('com_clipwizard_back')}
            </Button>
            <Button onClick={start} disabled={render.isLoading || !storyboard}>
              {render.isLoading ? <Spinner className="size-4" /> : null}
              {localize(error ? 'com_clipwizard_retry' : 'com_clipwizard_render_start')}
            </Button>
          </div>
        </>
      )}
    </section>
  );
}
