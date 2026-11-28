import { useState } from 'react';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import { Button, Spinner, Textarea } from '@librechat/client';
import type {
  TClipWizardConfigResponse,
  TClipWizardErrorCode,
  TClipWizardScriptLimits,
} from 'librechat-data-provider';
import type { ClipWizardStoryboardState } from '~/store/clipWizard';
import {
  clipWizardImagesAtom,
  clipWizardModeAtom,
  clipWizardScriptAtom,
  clipWizardScriptResultAtom,
  clipWizardSettingsAtom,
  clipWizardStepAtom,
  clipWizardStoryboardAtom,
  clipWizardTopicAtom,
} from '~/store/clipWizard';
import { clipWizardErrorCode, clipWizardScriptLimits } from './errors';
import { useDraftClipWizardMutation } from '~/data-provider';
import { useClipWizardModel } from './Model';
import { useLocalize } from '~/hooks';
import Notice from './Notice';
import Model from './Model';

/** A storyboard object with a scenes list, or null when the text is not one. */
export function parseStoryboard(text: string): ClipWizardStoryboardState | null {
  try {
    const value: unknown = JSON.parse(text);
    if (
      value != null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Array.isArray((value as { scenes?: unknown }).scenes) &&
      (value as { scenes: unknown[] }).scenes.every(
        (scene) => scene != null && typeof scene === 'object' && !Array.isArray(scene),
      )
    ) {
      return value as ClipWizardStoryboardState;
    }
  } catch {
    // not JSON
  }
  return null;
}

/** Rough spoken length of a script, from its word count (the server's estimate decides). */
export const estimateSpokenSec = (text: string): number =>
  Math.ceil(text.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length / 2.2);

export default function Topic({ config }: { config: TClipWizardConfigResponse }) {
  const localize = useLocalize();
  const [topic, setTopic] = useAtom(clipWizardTopicAtom);
  const [mode, setMode] = useAtom(clipWizardModeAtom);
  const [script, setScript] = useAtom(clipWizardScriptAtom);
  const [tooLong, setTooLong] = useState<TClipWizardScriptLimits | null>(null);
  const [storyboard, setStoryboard] = useAtom(clipWizardStoryboardAtom);
  const setStep = useSetAtom(clipWizardStepAtom);
  const setScriptResult = useSetAtom(clipWizardScriptResultAtom);
  const [text, setText] = useState(() => (storyboard ? JSON.stringify(storyboard, null, 2) : ''));
  const [invalid, setInvalid] = useState(false);
  const settings = useAtomValue(clipWizardSettingsAtom);
  const images = useAtomValue(clipWizardImagesAtom);
  const [modelId] = useClipWizardModel(config);
  const draft = useDraftClipWizardMutation();
  const [error, setError] = useState<TClipWizardErrorCode | null>(null);
  const isScript = mode === 'script';
  const input = isScript ? script : topic;
  const tooShort = input.trim().length < 3;
  const { maxScriptChars, maxChatChars } = config.limits;
  /** A long text in the topic tab is never cut: the user chooses to use it as «my text» */
  const topicTooLong = !isScript && input.trim().length > maxChatChars;

  const write = (part?: number) => {
    if (tooShort || topicTooLong || !modelId || draft.isLoading) {
      return;
    }
    setError(null);
    setTooLong(null);
    draft.mutate(
      {
        topic: input.trim(),
        ...(isScript ? { mode: 'script' as const } : {}),
        ...(isScript && part != null ? { part } : {}),
        settings: {
          aspectRatio: settings.aspectRatio,
          targetDurationSec: settings.targetDurationSec,
        },
        modelId,
        images,
      },
      {
        onSuccess: (result) => {
          setStoryboard(result.storyboard as ClipWizardStoryboardState);
          setScriptResult(result.script ?? null);
          setText(JSON.stringify(result.storyboard, null, 2));
          setStep('storyboard');
        },
        onError: (err) => {
          const code = clipWizardErrorCode(err);
          const limits = code === 'script_too_long' ? clipWizardScriptLimits(err) : null;
          setTooLong(limits);
          setError(limits ? null : code);
        },
      },
    );
  };

  const useText = () => {
    const parsed = parseStoryboard(text);
    setInvalid(parsed == null);
    if (parsed) {
      setStoryboard(parsed);
      setScriptResult(null);
    }
  };

  return (
    <section className="flex flex-col gap-4" aria-labelledby="clipwizard-topic-title">
      <h2 id="clipwizard-topic-title" className="text-lg font-semibold">
        {localize('com_clipwizard_step_topic')}
      </h2>
      <div role="tablist" aria-label={localize('com_clipwizard_mode_label')} className="flex gap-2">
        {(['topic', 'script'] as const).map((tab) => (
          <Button
            key={tab}
            role="tab"
            id={`clipwizard-tab-${tab}`}
            aria-selected={mode === tab}
            aria-controls="clipwizard-input-panel"
            variant={mode === tab ? 'default' : 'outline'}
            onClick={() => {
              setMode(tab);
              setTooLong(null);
              setError(null);
            }}
          >
            {localize(tab === 'topic' ? 'com_clipwizard_mode_topic' : 'com_clipwizard_mode_script')}
          </Button>
        ))}
      </div>
      <div
        id="clipwizard-input-panel"
        role="tabpanel"
        aria-labelledby={`clipwizard-tab-${mode}`}
        className="flex flex-col gap-1"
      >
        {isScript ? (
          <>
            <label className="flex flex-col gap-1 text-sm">
              {localize('com_clipwizard_script_label')}
              <Textarea
                value={script}
                onChange={(event) => {
                  setScript(event.target.value);
                  setTooLong(null);
                }}
                placeholder={localize('com_clipwizard_script_placeholder')}
                rows={14}
                maxLength={maxScriptChars}
                data-testid="clipwizard-script"
              />
            </label>
            <p className="text-text-secondary text-xs" data-testid="clipwizard-script-counter">
              {localize('com_clipwizard_script_counter', {
                0: script.length,
                1: maxScriptChars,
                2: estimateSpokenSec(script),
              })}
            </p>
            <p className="text-text-secondary text-xs">{localize('com_clipwizard_script_hint')}</p>
          </>
        ) : (
          <label className="flex flex-col gap-1 text-sm">
            {localize('com_clipwizard_topic_label')}
            <Textarea
              value={topic}
              onChange={(event) => setTopic(event.target.value)}
              placeholder={localize('com_clipwizard_topic_placeholder')}
              rows={3}
            />
          </label>
        )}
      </div>
      <Model config={config} />
      <div className="flex flex-col gap-2">
        <div>
          <Button
            onClick={() => write()}
            disabled={tooShort || topicTooLong || !modelId || draft.isLoading}
          >
            {draft.isLoading ? <Spinner className="size-4" /> : null}
            {localize('com_clipwizard_draft_write')}
          </Button>
        </div>
        {draft.isLoading ? (
          <p
            role="status"
            className="text-text-secondary text-sm"
            data-testid="clipwizard-draft-loading"
          >
            {localize('com_clipwizard_draft_working')}
          </p>
        ) : (
          <p className="text-text-secondary text-xs">{localize('com_clipwizard_draft_hint')}</p>
        )}
        {topicTooLong ? (
          <div
            role="alert"
            data-testid="clipwizard-topic-long"
            className="border-border-light flex flex-col gap-2 rounded-lg border px-3 py-2 text-sm"
          >
            <p>
              {localize('com_clipwizard_topic_long_title', {
                0: input.trim().length,
                1: maxChatChars,
              })}
            </p>
            <div>
              <Button
                variant="outline"
                onClick={() => {
                  setScript(topic);
                  setMode('script');
                }}
              >
                {localize('com_clipwizard_topic_long_use')}
              </Button>
            </div>
          </div>
        ) : null}
        {error ? <Notice code={error} /> : null}
        {tooLong ? (
          <div
            role="alert"
            data-testid="clipwizard-script-long"
            className="border-border-light flex flex-col gap-2 rounded-lg border px-3 py-2 text-sm"
          >
            <p className="font-medium">
              {localize('com_clipwizard_script_long_title', {
                0: tooLong.estimatedSec,
                1: tooLong.maxDurationSec,
              })}
            </p>
            <p className="text-text-secondary">{localize('com_clipwizard_script_long_owner')}</p>
            <p className="text-text-secondary">
              {localize('com_clipwizard_script_long_split', { 0: tooLong.parts })}
            </p>
            <div className="flex flex-wrap gap-2">
              {Array.from({ length: tooLong.parts }, (_, index) => (
                <Button
                  key={index}
                  variant="outline"
                  onClick={() => write(index + 1)}
                  disabled={!modelId || draft.isLoading}
                >
                  {localize('com_clipwizard_script_long_part', {
                    0: index + 1,
                    1: tooLong.parts,
                  })}
                </Button>
              ))}
            </div>
            <p className="text-text-secondary text-xs">
              {localize('com_clipwizard_script_long_trim')}
            </p>
          </div>
        ) : null}
      </div>
      <details className="flex flex-col gap-2 text-sm">
        <summary className="text-text-secondary cursor-pointer">
          {localize('com_clipwizard_advanced')}
        </summary>
        <div className="mt-2 flex flex-col gap-2">
          <label className="flex flex-col gap-1 text-sm">
            {localize('com_clipwizard_paste_label')}
            <Textarea
              value={text}
              onChange={(event) => {
                setText(event.target.value);
                setInvalid(false);
              }}
              rows={8}
              dir="ltr"
              spellCheck={false}
              aria-invalid={invalid}
            />
          </label>
          {invalid ? (
            <p role="alert" className="text-text-destructive text-sm">
              {localize('com_clipwizard_paste_invalid')}
            </p>
          ) : null}
          <div>
            <Button variant="outline" onClick={useText} disabled={!text.trim()}>
              {localize('com_clipwizard_paste_use')}
            </Button>
          </div>
        </div>
      </details>
      <div>
        <Button onClick={() => setStep('settings')}>{localize('com_clipwizard_next')}</Button>
      </div>
    </section>
  );
}
