import { useRef, useState } from 'react';
import { Play } from 'lucide-react';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import { Button, Dropdown, Spinner } from '@librechat/client';
import type {
  TClipWizardConfigResponse,
  TClipWizardErrorCode,
  TClipWizardImages,
  TClipWizardVoice,
} from 'librechat-data-provider';
import {
  clipWizardDraftFailureAtom,
  clipWizardImagesAtom,
  clipWizardSettingsAtom,
  clipWizardSettingsConfirmedAtom,
  clipWizardStoryboardAtom,
  clipWizardStepAtom,
  clipWizardToneIdAtom,
  clipWizardVoiceIdAtom,
  clipWizardOwnVoiceAtom,
} from '~/store/clipWizard';
import { useClipVoiceSampleMutation } from '~/data-provider';
import StyleSamples, { StyleSample } from './StyleSamples';
import { useClipWizardDraft } from './useDraft';
import { clipWizardErrorCode } from './errors';
import TtsTextPreview from './TtsTextPreview';
import { useLocalize } from '~/hooks';
import OwnVoice from './OwnVoice';
import Notice from './Notice';
import Music from './Music';
import Model from './Model';

type SampleState =
  | { voiceId: string; status: 'loading' }
  | { voiceId: string; status: 'error'; code: TClipWizardErrorCode };

function VoiceRow({
  voice,
  selected,
  onSelect,
  state,
  onPlay,
}: {
  voice: TClipWizardVoice;
  selected: boolean;
  onSelect: () => void;
  state?: SampleState;
  onPlay: () => void;
}) {
  const localize = useLocalize();
  const loading = state?.status === 'loading';
  return (
    <li className="flex flex-col gap-1">
      <div className="border-border-light flex items-center gap-3 rounded-lg border px-3 py-2">
        <label className="flex min-w-0 flex-1 items-center gap-2 text-sm">
          <input type="radio" name="clipwizard-voice" checked={selected} onChange={onSelect} />
          <span className="text-text-primary truncate">{voice.label}</span>
          <span className="text-text-secondary text-xs">
            {localize(
              voice.priceHint === 'paid'
                ? 'com_clipwizard_voice_paid'
                : 'com_clipwizard_voice_free',
            )}
          </span>
          {voice.textMode === 'optimized' ? (
            <span className="text-text-secondary text-xs">
              {localize('com_clipwizard_voice_optimized')}
            </span>
          ) : null}
        </label>
        {voice.hasSample ? (
          <Button
            size="sm"
            variant="outline"
            disabled={loading}
            onClick={onPlay}
            aria-label={localize('com_clipwizard_voice_play', { 0: voice.label })}
          >
            {loading ? (
              <Spinner className="size-4" />
            ) : (
              <Play className="size-4" aria-hidden="true" />
            )}
          </Button>
        ) : null}
      </div>
      {state?.status === 'error' ? <Notice code={state.code} /> : null}
    </li>
  );
}

/**
 * The narration tone, chosen apart from the voice. A paid voice is told how to read; a free voice
 * only changes the length estimate. Voices that suit the tone are one tap away, never forced.
 */
function ToneSettings({ config }: { config: TClipWizardConfigResponse }) {
  const localize = useLocalize();
  const [toneId, setToneId] = useAtom(clipWizardToneIdAtom);
  const [voiceId, setVoiceId] = useAtom(clipWizardVoiceIdAtom);
  const [ownVoice, setOwnVoice] = useAtom(clipWizardOwnVoiceAtom);
  const tones = config.tones ?? [];
  if (tones.length === 0 || !voiceId || ownVoice) {
    return null;
  }
  const tone = tones.find((item) => item.id === toneId);
  const suggested = (tone?.voices ?? [])
    .map((id) => config.voices.find((voice) => voice.id === id))
    .filter((voice): voice is TClipWizardVoice => voice != null);
  return (
    <fieldset className="flex flex-col gap-2" data-testid="clipwizard-tones">
      <legend className="mb-1 text-sm font-medium">{localize('com_clipwizard_tone')}</legend>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant={toneId === '' ? 'default' : 'outline'}
          aria-pressed={toneId === ''}
          onClick={() => setToneId('')}
        >
          {localize('com_clipwizard_tone_none')}
        </Button>
        {tones.map((item) => (
          <Button
            key={item.id}
            size="sm"
            variant={toneId === item.id ? 'default' : 'outline'}
            aria-pressed={toneId === item.id}
            onClick={() => setToneId(item.id)}
            data-testid={`clipwizard-tone-${item.id}`}
          >
            {item.label}
          </Button>
        ))}
      </div>
      {suggested.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2" data-testid="clipwizard-tone-voices">
          <span className="text-text-secondary text-xs">
            {localize('com_clipwizard_tone_suggested')}
          </span>
          {suggested.map((voice) => (
            <Button
              key={voice.id}
              size="sm"
              variant={voice.id === voiceId ? 'default' : 'outline'}
              aria-pressed={voice.id === voiceId}
              onClick={() => {
                setVoiceId(voice.id);
                setOwnVoice(null);
              }}
            >
              {voice.label}
            </Button>
          ))}
        </div>
      ) : null}
      <p className="text-text-secondary text-xs" data-testid="clipwizard-tone-cost">
        {localize('com_clipwizard_tone_cost')}
      </p>
    </fieldset>
  );
}

/** Where AI images come from: built-in styles, an image model, and a spending cap. */
function ImageSettings({ config }: { config: TClipWizardConfigResponse }) {
  const localize = useLocalize();
  const [images, setImages] = useAtom(clipWizardImagesAtom);
  const sources: Array<{ id: TClipWizardImages['source']; label: Parameters<typeof localize>[0] }> =
    [{ id: 'builtin', label: 'com_clipwizard_images_builtin' }];
  const modelsOf = (source: 'openrouter' | 'higgsfield') =>
    config.imageModels.filter((model) => model.source === source);
  if (config.imageSources.ai && modelsOf('openrouter').length > 0) {
    sources.push({ id: 'openrouter', label: 'com_clipwizard_images_ai' });
  }
  /** Higgsfield exists in the UI only while the server says it is connected */
  if (config.imageSources.higgsfield && modelsOf('higgsfield').length > 0) {
    sources.push({ id: 'higgsfield', label: 'com_clipwizard_images_higgsfield' });
  }
  const models = images.source === 'builtin' ? [] : modelsOf(images.source);
  const model = models.find((item) => item.id === images.modelId) ?? models[0];
  const cap = config.imageCapCredits;

  const choose = (source: TClipWizardImages['source']) => {
    if (source === 'builtin') {
      setImages({ source });
      return;
    }
    const first = modelsOf(source)[0];
    setImages({
      source,
      modelId: first?.id,
      ...(images.maxCredits != null ? { maxCredits: images.maxCredits } : {}),
    });
  };

  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-1 text-sm font-medium">
        {localize('com_clipwizard_images_title')}
      </legend>
      <div className="flex flex-wrap gap-2">
        {sources.map((source) => (
          <Button
            key={source.id}
            size="sm"
            variant={images.source === source.id ? 'default' : 'outline'}
            aria-pressed={images.source === source.id}
            onClick={() => choose(source.id)}
          >
            {localize(source.label)}
          </Button>
        ))}
      </div>
      {config.availability && config.availability.images !== 'on' ? (
        <p className="text-text-secondary text-xs" data-testid="clipwizard-images-unavailable">
          {localize(
            config.availability.images === 'off'
              ? 'com_clipwizard_images_off'
              : 'com_clipwizard_images_no_models',
          )}
        </p>
      ) : null}
      {images.source === 'builtin' && config.themes.length > 0 ? (
        <StyleSamples themes={config.themes} />
      ) : null}
      {images.source !== 'builtin' && model ? (
        <>
          {model.hasSample ? (
            <ul className="w-48">
              <StyleSample kind="image" id={model.id} label={model.label} />
            </ul>
          ) : model.samplePending ? (
            <p
              className="bg-surface-secondary text-text-secondary flex aspect-video w-48 items-center justify-center rounded-md text-xs"
              data-testid="clipwizard-image-sample-pending"
            >
              {localize('com_clipwizard_style_sample_pending')}
            </p>
          ) : (
            <p
              className="bg-surface-secondary text-text-secondary flex aspect-video w-48 items-center justify-center rounded-md p-2 text-center text-xs"
              data-testid="clipwizard-image-sample-off"
            >
              {localize(
                config.availability?.modelSamples === false
                  ? 'com_clipwizard_style_sample_off'
                  : 'com_clipwizard_style_sample_none',
              )}
            </p>
          )}
          <span id="clipwizard-image-model-label" className="text-sm">
            {localize('com_clipwizard_images_model')}
          </span>
          <Dropdown
            value={model.id}
            onChange={(modelId) => setImages({ ...images, modelId })}
            options={models.map((item) => ({ value: item.id, label: item.label }))}
            aria-labelledby="clipwizard-image-model-label"
            testId="clipwizard-image-model"
            variant="field"
          />
          <p className="text-text-secondary text-xs" data-testid="clipwizard-image-credits">
            {localize('com_clipwizard_images_credits', { 0: model.credits })}
          </p>
          <label className="flex flex-col gap-1 text-sm">
            {cap > 0
              ? localize('com_clipwizard_images_cap_max', { 0: cap })
              : localize('com_clipwizard_images_cap')}
            <input
              type="number"
              min={0}
              max={cap > 0 ? cap : undefined}
              value={images.maxCredits ?? ''}
              onChange={(event) => {
                if (event.target.value === '') {
                  const { maxCredits: _drop, ...rest } = images;
                  setImages(rest);
                  return;
                }
                const value = Math.round(Number(event.target.value));
                if (Number.isFinite(value)) {
                  setImages({
                    ...images,
                    maxCredits: Math.min(cap > 0 ? cap : value, Math.max(0, value)),
                  });
                }
              }}
              className="border-border-light w-32 rounded-lg border bg-transparent px-2 py-1"
            />
          </label>
        </>
      ) : null}
    </fieldset>
  );
}

/** Clip length: chosen by the AI from the content (default), or a number the user sets. */
function DurationSettings({ config }: { config: TClipWizardConfigResponse }) {
  const localize = useLocalize();
  const [settings, setSettings] = useAtom(clipWizardSettingsAtom);
  const storyboard = useAtomValue(clipWizardStoryboardAtom);
  const autoAllowed = config.duration?.auto !== false;
  const manual = settings.durationMode === 'manual' || !autoAllowed;
  const max = config.limits.maxDurationSec;
  /** Sum of the scenes' own lengths; the render stretches a scene to fit its narration */
  const estimate = storyboard
    ? Math.round(
        storyboard.scenes.reduce((sum, scene) => sum + (Number(scene.duration_sec) || 0), 0),
      )
    : null;
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-1 text-sm font-medium">
        {localize('com_clipwizard_settings_duration_title')}
      </legend>
      <div className="flex flex-wrap gap-2">
        {autoAllowed ? (
          <Button
            size="sm"
            variant={manual ? 'outline' : 'default'}
            aria-pressed={!manual}
            data-testid="clipwizard-duration-auto"
            onClick={() => setSettings({ ...settings, durationMode: 'auto' })}
          >
            {localize('com_clipwizard_settings_duration_auto')}
          </Button>
        ) : null}
        <Button
          size="sm"
          variant={manual ? 'default' : 'outline'}
          aria-pressed={manual}
          data-testid="clipwizard-duration-manual"
          onClick={() => setSettings({ ...settings, durationMode: 'manual' })}
        >
          {localize('com_clipwizard_settings_duration_manual')}
        </Button>
      </div>
      {manual ? (
        <label className="flex flex-col gap-1 text-sm">
          {localize('com_clipwizard_settings_duration', { 0: max })}
          <input
            type="number"
            min={5}
            max={max}
            value={settings.targetDurationSec}
            onChange={(event) => {
              const value = Math.round(Number(event.target.value));
              if (Number.isFinite(value)) {
                setSettings({
                  ...settings,
                  targetDurationSec: Math.min(max, Math.max(5, value)),
                });
              }
            }}
            className="border-border-light w-28 rounded-lg border bg-transparent px-2 py-1"
          />
        </label>
      ) : (
        <p className="text-text-secondary text-xs" data-testid="clipwizard-duration-auto-hint">
          {localize('com_clipwizard_settings_duration_auto_hint', { 0: max })}
        </p>
      )}
      <p className="text-text-secondary text-xs" data-testid="clipwizard-duration-estimate">
        {estimate != null
          ? localize('com_clipwizard_settings_duration_estimate', { 0: estimate })
          : localize('com_clipwizard_settings_duration_estimate_none')}
      </p>
    </fieldset>
  );
}

/** Aspect ratio, target length and the narration voice, with a sample to hear first. */
export default function Settings({ config }: { config: TClipWizardConfigResponse }) {
  const localize = useLocalize();
  const [settings, setSettings] = useAtom(clipWizardSettingsAtom);
  const [voiceId, setVoiceId] = useAtom(clipWizardVoiceIdAtom);
  const toneId = useAtomValue(clipWizardToneIdAtom);
  const [ownVoice, setOwnVoice] = useAtom(clipWizardOwnVoiceAtom);
  const setStep = useSetAtom(clipWizardStepAtom);
  const setConfirmed = useSetAtom(clipWizardSettingsConfirmedAtom);
  const storyboard = useAtomValue(clipWizardStoryboardAtom);
  const failure = useAtomValue(clipWizardDraftFailureAtom);
  const { write, drafting, canWrite } = useClipWizardDraft(config);
  const sample = useClipVoiceSampleMutation();
  const [state, setState] = useState<SampleState | undefined>();
  /** Samples already fetched in this visit; replaying one asks the server for nothing. */
  const heard = useRef(new Map<string, string>());

  const play = (src: string) => {
    const audio = new Audio(src);
    void audio.play()?.catch(() => undefined);
  };

  const onPlay = (id: string) => {
    /** Only a paid voice reads in a tone, so a free voice keeps one sample for every tone */
    const paid = config.voices.find((voice) => voice.id === id)?.provider === 'openrouter';
    const tone = paid && toneId ? toneId : undefined;
    const cacheKey = `${id}|${tone ?? ''}`;
    const known = heard.current.get(cacheKey);
    if (known) {
      play(known);
      return;
    }
    setState({ voiceId: id, status: 'loading' });
    sample.mutate(
      { voiceId: id, ...(tone ? { toneId: tone } : {}) },
      {
        onSuccess: (data) => {
          const src = `data:${data.mime};base64,${data.base64}`;
          heard.current.set(cacheKey, src);
          setState(undefined);
          play(src);
        },
        onError: (error) =>
          setState({ voiceId: id, status: 'error', code: clipWizardErrorCode(error) }),
      },
    );
  };

  return (
    <section className="flex flex-col gap-5" aria-labelledby="clipwizard-settings-title">
      <h2 id="clipwizard-settings-title" className="text-lg font-semibold">
        {localize('com_clipwizard_step_settings')}
      </h2>
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-sm font-medium">
          {localize('com_clipwizard_settings_aspect')}
        </legend>
        <div className="flex flex-wrap gap-2">
          {config.aspectRatios.map((ratio) => (
            <Button
              key={ratio}
              size="sm"
              variant={settings.aspectRatio === ratio ? 'default' : 'outline'}
              aria-pressed={settings.aspectRatio === ratio}
              onClick={() => setSettings({ ...settings, aspectRatio: ratio })}
            >
              {ratio}
            </Button>
          ))}
        </div>
      </fieldset>
      <DurationSettings config={config} />
      <Model config={config} />
      <ImageSettings config={config} />
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-sm font-medium">
          {localize('com_clipwizard_settings_voice')}
        </legend>
        {config.voices.length === 0 ? (
          <p className="text-text-secondary text-sm">{localize('com_clipwizard_voice_empty')}</p>
        ) : (
          <ul className="flex flex-col gap-2">
            <li className="border-border-light rounded-lg border px-3 py-2">
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="clipwizard-voice"
                  checked={voiceId === '' && !ownVoice}
                  onChange={() => {
                    setVoiceId('');
                    setOwnVoice(null);
                  }}
                />
                {localize('com_clipwizard_voice_none')}
              </label>
            </li>
            {config.voices.map((voice) => (
              <VoiceRow
                key={voice.id}
                voice={voice}
                selected={voiceId === voice.id && !ownVoice}
                onSelect={() => {
                  setVoiceId(voice.id);
                  setOwnVoice(null);
                }}
                state={state?.voiceId === voice.id ? state : undefined}
                onPlay={() => onPlay(voice.id)}
              />
            ))}
          </ul>
        )}
        <ToneSettings config={config} />
        {config.voices.some((voice) => voice.id === voiceId && voice.textMode === 'optimized') &&
        !ownVoice ? (
          <TtsTextPreview />
        ) : null}
        {config.availability?.paidVoicesHidden ? (
          <p className="text-text-secondary text-xs" data-testid="clipwizard-voices-hidden">
            {localize('com_clipwizard_voices_hidden')}
          </p>
        ) : null}
        {config.ownVoice.enabled ? (
          <OwnVoice config={config} />
        ) : (
          <p className="text-text-secondary text-xs" data-testid="clipwizard-ownvoice-off">
            {localize('com_clipwizard_ownvoice_off')}
          </p>
        )}
      </fieldset>
      <Music config={config} />
      {storyboard ? null : (
        <p className="text-text-secondary text-sm" data-testid="clipwizard-settings-before-draft">
          {localize('com_clipwizard_settings_before_draft')}
        </p>
      )}
      {drafting ? (
        <p
          role="status"
          className="text-text-secondary text-sm"
          data-testid="clipwizard-draft-loading"
        >
          {localize('com_clipwizard_draft_working')}
        </p>
      ) : null}
      {failure?.code ? <Notice code={failure.code} /> : null}
      {storyboard ? (
        <p className="text-text-secondary text-xs" data-testid="clipwizard-settings-rewrite-hint">
          {localize('com_clipwizard_settings_rewrite_hint')}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" onClick={() => setStep('topic')}>
          {localize('com_clipwizard_back')}
        </Button>
        {storyboard ? (
          <>
            <Button
              variant="outline"
              onClick={() => write()}
              disabled={!canWrite}
              data-testid="clipwizard-rewrite"
            >
              {drafting ? <Spinner className="size-4" /> : null}
              {localize('com_clipwizard_draft_again')}
            </Button>
            <Button
              onClick={() => {
                setConfirmed(true);
                setStep('storyboard');
              }}
            >
              {localize('com_clipwizard_next')}
            </Button>
          </>
        ) : (
          <Button onClick={() => write()} disabled={!canWrite}>
            {drafting ? <Spinner className="size-4" /> : null}
            {localize('com_clipwizard_draft_write')}
          </Button>
        )}
      </div>
    </section>
  );
}
