import { useRef, useState } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { ImagePlus, Sparkles, Trash2 } from 'lucide-react';
import { Button, Dropdown, Spinner, Textarea } from '@librechat/client';
import type { TClipWizardConfigResponse, TClipWizardErrorCode } from 'librechat-data-provider';
import {
  clipWizardImagesAtom,
  clipWizardSceneImageKindAtom,
  clipWizardSceneImagePromptAtom,
  clipWizardStoryboardAtom,
} from '~/store/clipWizard';
import {
  useScenePromptClipWizardMutation,
  useSceneSvgClipWizardMutation,
  useSceneUploadClipWizardMutation,
} from '~/data-provider';
import { clipWizardErrorCode } from './errors';
import { useClipWizardModel } from './Model';
import { useLocalize } from '~/hooks';
import Notice from './Notice';

/** Scene types that can carry a picture. */
export const IMAGE_SCENES: ReadonlySet<string> = new Set(['image', 'split', 'logo']);

type Kind = 'svg' | 'ai' | 'upload';
type Picture = Record<string, unknown>;

/** The SVG as an image source: it is only ever shown through `<img>`, never as inline HTML. */
export const svgDataUrl = (svg: string): string =>
  `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(svg)))}`;

const ALLOWED_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

const toBase64 = (file: File): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

/** Whether this deployment offers any way to give a scene a picture. */
export const sceneImagesOffered = (config: TClipWizardConfigResponse): boolean =>
  config.sceneImages.svg ||
  config.sceneImages.upload ||
  config.imageSources.ai ||
  config.imageSources.higgsfield;

/**
 * The picture of one scene: choose where it comes from (model-drawn SVG, an AI picture, or the
 * user's own file), generate or upload, replace, or remove. An AI picture is only set here: it is
 * made at render time, and the storyboard's estimate shows its cost before anything is spent.
 */
export default function SceneImage({
  config,
  index,
  scene,
  aspectRatio,
  onChange,
}: {
  config: TClipWizardConfigResponse;
  index: number;
  scene: Picture;
  aspectRatio: string;
  onChange: (image: Picture | null) => void;
}) {
  const localize = useLocalize();
  const [modelId] = useClipWizardModel(config);
  const svgMutation = useSceneSvgClipWizardMutation();
  const uploadMutation = useSceneUploadClipWizardMutation();
  const promptMutation = useScenePromptClipWizardMutation();
  const storyboard = useAtomValue(clipWizardStoryboardAtom);
  const images = useAtomValue(clipWizardImagesAtom);
  const [kinds_, setKinds] = useAtom(clipWizardSceneImageKindAtom);
  const [prompts, setPrompts] = useAtom(clipWizardSceneImagePromptAtom);
  const aiOffered = config.imageSources.ai || config.imageSources.higgsfield;
  const kinds: Kind[] = [
    ...(config.sceneImages.svg ? (['svg'] as const) : []),
    ...(aiOffered ? (['ai'] as const) : []),
    ...(config.sceneImages.upload ? (['upload'] as const) : []),
  ];
  /** Kept in Jotai so leaving the step and coming back keeps the source and the text */
  const kind: Kind = kinds_[index] && kinds.includes(kinds_[index]) ? kinds_[index] : kinds[0];
  const setKind = (value: Kind) => setKinds((all) => ({ ...all, [index]: value }));
  /** Starts empty on purpose: nothing is written for the user and nothing is spent unasked */
  const prompt = prompts[index] ?? '';
  const setPrompt = (value: string) => setPrompts((all) => ({ ...all, [index]: value }));
  const [animated, setAnimated] = useState(false);
  const [error, setError] = useState<TClipWizardErrorCode | null>(null);
  const [tooBig, setTooBig] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const current = scene.image as Picture | undefined;
  const busy = svgMutation.isLoading || uploadMutation.isLoading || promptMutation.isLoading;
  /** The cost of the model the user picked, never of the first one in the list */
  const perImage = images.modelId
    ? config.imageModels.find((model) => model.id === images.modelId)?.credits
    : undefined;

  const writeFromScene = () => {
    if (!modelId || !storyboard || busy) {
      return;
    }
    setError(null);
    promptMutation.mutate(
      { modelId, storyboard, scene: index, kind: kind === 'svg' ? 'svg' : 'ai' },
      {
        onSuccess: (result) => setPrompt(result.prompt),
        onError: (err) => setError(clipWizardErrorCode(err)),
      },
    );
  };

  const generate = () => {
    const text = prompt.trim();
    if (!text || !modelId || busy) {
      return;
    }
    setError(null);
    svgMutation.mutate(
      {
        modelId,
        prompt: text,
        animated,
        ...(['9:16', '4:5', '1:1', '16:9'].includes(aspectRatio)
          ? { aspectRatio: aspectRatio as '9:16' | '4:5' | '1:1' | '16:9' }
          : {}),
      },
      {
        onSuccess: (result) => onChange({ source: 'svg', svg: result.svg }),
        onError: (err) => setError(clipWizardErrorCode(err)),
      },
    );
  };

  const upload = async (file: File | undefined) => {
    if (!file) {
      return;
    }
    setError(null);
    setTooBig(false);
    if (file.size > config.sceneImages.maxUploadMb * 1024 * 1024) {
      setTooBig(true);
      return;
    }
    if (!ALLOWED_TYPES.includes(file.type)) {
      setError('invalid_image');
      return;
    }
    const base64 = await toBase64(file).catch(() => '');
    if (base64.length < 16) {
      setError('invalid_image');
      return;
    }
    uploadMutation.mutate(
      { base64 },
      {
        onSuccess: (result) => onChange({ source: 'file', file_id: result.fileId }),
        onError: (err) => setError(clipWizardErrorCode(err)),
      },
    );
  };

  const kindLabel: Record<Kind, string> = {
    svg: localize('com_clipwizard_img_kind_svg'),
    ai: localize('com_clipwizard_img_kind_ai'),
    upload: localize('com_clipwizard_img_kind_upload'),
  };

  return (
    <fieldset
      className="border-border-light flex flex-col gap-2 rounded-lg border px-3 py-2"
      data-testid={`clipwizard-sceneimage-${index}`}
    >
      <legend className="px-1 text-sm font-medium">
        {localize('com_clipwizard_img_title', { 0: index + 1 })}
      </legend>
      {current ? (
        <div className="flex items-center gap-2 text-sm">
          {current.source === 'svg' && typeof current.svg === 'string' ? (
            <img
              src={svgDataUrl(current.svg)}
              alt={localize('com_clipwizard_img_alt', { 0: index + 1 })}
              className="border-border-light h-20 rounded border"
              data-testid={`clipwizard-sceneimage-preview-${index}`}
            />
          ) : (
            <span data-testid={`clipwizard-sceneimage-current-${index}`}>
              {current.source === 'ai'
                ? localize('com_clipwizard_img_current_ai')
                : current.source === 'file'
                  ? localize('com_clipwizard_img_current_file')
                  : localize('com_clipwizard_img_current_other')}
            </span>
          )}
          <Button
            size="sm"
            variant="outline"
            onClick={() => onChange(null)}
            aria-label={localize('com_clipwizard_img_remove', { 0: index + 1 })}
            data-testid={`clipwizard-sceneimage-remove-${index}`}
          >
            <Trash2 className="size-4" aria-hidden="true" />
          </Button>
        </div>
      ) : (
        <p className="text-text-secondary text-xs">{localize('com_clipwizard_img_none')}</p>
      )}
      <div className="flex flex-col gap-1 text-sm">
        <span id={`clipwizard-img-kind-${index}`}>{localize('com_clipwizard_img_kind')}</span>
        <Dropdown
          value={kind}
          onChange={(value) => setKind(value as Kind)}
          options={kinds.map((item) => ({ value: item, label: kindLabel[item] }))}
          aria-labelledby={`clipwizard-img-kind-${index}`}
          testId={`clipwizard-sceneimage-kind-${index}`}
          variant="field"
        />
      </div>
      {kind === 'upload' ? (
        <div className="flex flex-col gap-1">
          <input
            ref={input}
            type="file"
            accept={ALLOWED_TYPES.join(',')}
            className="sr-only"
            tabIndex={-1}
            data-testid={`clipwizard-sceneimage-file-${index}`}
            onChange={(event) => {
              void upload(event.target.files?.[0]);
              event.target.value = '';
            }}
          />
          <div>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => input.current?.click()}>
              {uploadMutation.isLoading ? (
                <Spinner className="size-4" />
              ) : (
                <ImagePlus className="size-4" aria-hidden="true" />
              )}
              {current ? localize('com_clipwizard_img_replace') : localize('com_clipwizard_img_choose')}
            </Button>
          </div>
          <p className="text-text-secondary text-xs">
            {localize('com_clipwizard_img_upload_hint', { 0: config.sceneImages.maxUploadMb })}
          </p>
          {tooBig ? (
            <p role="alert" className="text-text-destructive text-xs">
              {localize('com_clipwizard_img_too_big', { 0: config.sceneImages.maxUploadMb })}
            </p>
          ) : null}
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <label className="flex flex-col gap-1 text-sm">
            {localize('com_clipwizard_img_prompt')}
            <Textarea
              value={prompt}
              rows={2}
              maxLength={kind === 'svg' ? 600 : 500}
              placeholder={localize('com_clipwizard_img_prompt_placeholder')}
              onChange={(event) => setPrompt(event.target.value)}
            />
          </label>
          {kind === 'svg' ? (
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={animated}
                onChange={(event) => setAnimated(event.target.checked)}
              />
              {localize('com_clipwizard_img_animated')}
            </label>
          ) : null}
          {kind === 'svg' ? (
            <p className="text-text-secondary text-xs">{localize('com_clipwizard_img_svg_cost')}</p>
          ) : (
            <p className="text-text-secondary text-xs" data-testid={`clipwizard-sceneimage-cost-${index}`}>
              {perImage != null
                ? localize('com_clipwizard_img_ai_cost', { 0: perImage })
                : localize('com_clipwizard_img_ai_cost_unknown')}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={busy || !prompt.trim() || (kind === 'svg' && !modelId)}
              onClick={kind === 'svg' ? generate : () => onChange({ source: 'ai', prompt: prompt.trim() })}
              data-testid={`clipwizard-sceneimage-generate-${index}`}
            >
              {svgMutation.isLoading ? <Spinner className="size-4" /> : null}
              {current ? localize('com_clipwizard_img_regenerate') : localize('com_clipwizard_img_generate')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy || !modelId || !storyboard}
              onClick={writeFromScene}
              data-testid={`clipwizard-sceneimage-write-${index}`}
            >
              {promptMutation.isLoading ? (
                <Spinner className="size-4" />
              ) : (
                <Sparkles className="size-4" aria-hidden="true" />
              )}
              {localize('com_clipwizard_img_write')}
            </Button>
          </div>
          <p className="text-text-secondary text-xs" data-testid={`clipwizard-sceneimage-write-cost-${index}`}>
            {localize('com_clipwizard_img_write_cost')}
          </p>
        </div>
      )}
      {error ? <Notice code={error} /> : null}
    </fieldset>
  );
}
