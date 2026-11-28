import { Sparkles } from 'lucide-react';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import { Button, Spinner, Textarea } from '@librechat/client';
import { useRef, useState } from 'react';
import type {
  TClipWizardConfigResponse,
  TClipWizardEditTarget,
  TClipWizardErrorCode,
} from 'librechat-data-provider';
import type { ClipWizardStoryboardState } from '~/store/clipWizard';
import {
  clipWizardAiEditAtom,
  clipWizardAiUndoAtom,
  clipWizardImagesAtom,
  clipWizardSettingsAtom,
  clipWizardStoryboardAtom,
  clipWizardTopicAtom,
} from '~/store/clipWizard';
import type { TranslationKeys } from '~/hooks';
import { useEditClipWizardMutation } from '~/data-provider';
import { clipWizardErrorCode } from './errors';
import { useClipWizardModel } from './Model';
import { useLocalize } from '~/hooks';
import Notice from './Notice';

export const sameTarget = (a: TClipWizardEditTarget, b: TClipWizardEditTarget): boolean =>
  a.kind === b.kind &&
  (a.kind === 'storyboard' || (b.kind !== 'storyboard' && a.scene === b.scene));

const LABELS: Record<TClipWizardEditTarget['kind'], TranslationKeys> = {
  storyboard: 'com_clipwizard_ai_ask_storyboard',
  scene: 'com_clipwizard_ai_ask_scene',
  narration: 'com_clipwizard_ai_ask_narration',
  onScreenText: 'com_clipwizard_ai_ask_text',
  sceneType: 'com_clipwizard_ai_ask_type',
};

/** The «ask AI» button of one part of the storyboard; it opens that part's prompt box. */
export function AskAiButton({ target }: { target: TClipWizardEditTarget }) {
  const localize = useLocalize();
  const [open, setOpen] = useAtom(clipWizardAiEditAtom);
  const active = open != null && sameTarget(open.target, target);
  const label = localize(LABELS[target.kind], {
    0: target.kind === 'storyboard' ? '' : target.scene + 1,
  });
  return (
    <Button
      size="sm"
      variant="outline"
      aria-label={label}
      aria-pressed={active}
      data-testid={`clipwizard-ai-ask-${target.kind}${target.kind === 'storyboard' ? '' : `-${target.scene}`}`}
      onClick={() => setOpen(active ? null : { target, instruction: '' })}
    >
      <Sparkles className="size-4" aria-hidden="true" />
      <span aria-hidden="true">{localize('com_clipwizard_ai_short')}</span>
    </Button>
  );
}

/** The prompt box when it is open for this scene (or for the whole storyboard when `scene` is absent). */
export function AiEditBox({
  config,
  scene,
  onChanged,
}: {
  config: TClipWizardConfigResponse;
  scene?: number;
  /** Called after the storyboard was replaced, so the host can drop checks of the old one */
  onChanged: (next: ClipWizardStoryboardState) => void;
}) {
  const open = useAtomValue(clipWizardAiEditAtom);
  const here =
    open != null &&
    (open.target.kind === 'storyboard' ? scene == null : open.target.scene === scene);
  return here ? (
    <AiPrompt
      config={config}
      target={open.target}
      instruction={open.instruction}
      onChanged={onChanged}
    />
  ) : null;
}

/**
 * The prompt box of the open target. The model changes only that target (the server enforces it);
 * the previous storyboard is kept for one undo.
 */
function AiPrompt({
  config,
  target,
  instruction,
  onChanged,
}: {
  config: TClipWizardConfigResponse;
  target: TClipWizardEditTarget;
  instruction: string;
  onChanged: (next: ClipWizardStoryboardState) => void;
}) {
  const localize = useLocalize();
  const setOpen = useSetAtom(clipWizardAiEditAtom);
  const storyboard = useAtomValue(clipWizardStoryboardAtom);
  const setUndo = useSetAtom(clipWizardAiUndoAtom);
  const topic = useAtomValue(clipWizardTopicAtom);
  const settings = useAtomValue(clipWizardSettingsAtom);
  const images = useAtomValue(clipWizardImagesAtom);
  const [modelId] = useClipWizardModel(config);
  const edit = useEditClipWizardMutation();
  const [error, setError] = useState<TClipWizardErrorCode | null>(null);
  const [stale, setStale] = useState(false);
  const latest = useRef(storyboard);
  latest.current = storyboard;
  if (!storyboard) {
    return null;
  }
  const label = localize(LABELS[target.kind], {
    0: target.kind === 'storyboard' ? '' : target.scene + 1,
  });

  const send = () => {
    const text = instruction.trim();
    if (!text || !modelId || edit.isLoading) {
      return;
    }
    setError(null);
    setStale(false);
    edit.mutate(
      {
        modelId,
        target,
        instruction: text,
        storyboard,
        ...(topic.trim() ? { topic } : {}),
        settings: {
          aspectRatio: settings.aspectRatio,
          targetDurationSec: settings.targetDurationSec,
        },
        images,
      },
      {
        onSuccess: (result) => {
          if (latest.current !== storyboard) {
            setStale(true);
            return;
          }
          const next = result.storyboard as ClipWizardStoryboardState;
          setUndo({ before: storyboard, after: next, reply: result.reply });
          onChanged(next);
          setOpen(null);
        },
        onError: (err) => setError(clipWizardErrorCode(err)),
      },
    );
  };

  return (
    <div
      role="group"
      aria-label={label}
      data-testid="clipwizard-ai-box"
      className="border-border-light flex flex-col gap-2 rounded-lg border p-2"
    >
      <label className="flex flex-col gap-1 text-sm">
        {localize('com_clipwizard_ai_prompt_label')}
        <Textarea
          value={instruction}
          onChange={(event) => setOpen({ target, instruction: event.target.value })}
          rows={2}
          maxLength={config.limits.maxChatChars}
          disabled={edit.isLoading}
          placeholder={localize('com_clipwizard_ai_prompt_placeholder')}
        />
      </label>
      <p className="text-text-secondary text-xs">{localize('com_clipwizard_ai_hint')}</p>
      {!modelId ? (
        <p className="text-text-secondary text-xs">{localize('com_clipwizard_ai_no_model')}</p>
      ) : null}
      {edit.isLoading ? (
        <div
          role="status"
          className="flex items-center gap-2 text-sm"
          data-testid="clipwizard-ai-loading"
        >
          <Spinner className="size-4" />
          {localize('com_clipwizard_ai_working')}
        </div>
      ) : null}
      {error ? <Notice code={error} /> : null}
      {stale ? (
        <p role="alert" className="text-text-destructive text-xs">
          {localize('com_clipwizard_ai_stale')}
        </p>
      ) : null}
      <div className="flex gap-2">
        <Button
          size="sm"
          onClick={send}
          disabled={!instruction.trim() || !modelId || edit.isLoading}
        >
          {localize('com_clipwizard_ai_send')}
        </Button>
        <Button size="sm" variant="outline" onClick={() => setOpen(null)} disabled={edit.isLoading}>
          {localize('com_clipwizard_ai_cancel')}
        </Button>
      </div>
    </div>
  );
}

/** Says the last AI change and offers one undo while that change is still what is on screen. */
export function AiUndo({ onUndo }: { onUndo: (before: ClipWizardStoryboardState) => void }) {
  const localize = useLocalize();
  const [undo, setUndo] = useAtom(clipWizardAiUndoAtom);
  const [storyboard] = useAtom(clipWizardStoryboardAtom);
  if (!undo || undo.after !== storyboard) {
    return null;
  }
  return (
    <div
      role="status"
      data-testid="clipwizard-ai-done"
      className="border-border-light flex flex-wrap items-center gap-2 rounded-lg border px-3 py-2 text-sm"
    >
      <span>{localize('com_clipwizard_ai_done', { 0: undo.reply })}</span>
      <Button
        size="sm"
        variant="outline"
        onClick={() => {
          onUndo(undo.before);
          setUndo(null);
        }}
      >
        {localize('com_clipwizard_ai_undo')}
      </Button>
    </div>
  );
}
