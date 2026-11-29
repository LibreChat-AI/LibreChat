import { useMutation, useQuery } from '@tanstack/react-query';
import { QueryKeys, MutationKeys, dataService } from 'librechat-data-provider';
import type {
  TClipWizardChatRequest,
  TClipWizardChatResponse,
  TClipWizardEditRequest,
  TClipWizardEditResponse,
  TClipWizardConfigResponse,
  TClipWizardDraftRequest,
  TClipWizardDraftResponse,
  TClipWizardEstimateRequest,
  TClipWizardEstimateResponse,
  TClipWizardPreviewRequest,
  TClipWizardPreviewResponse,
  TClipWizardRenderRequest,
  TClipWizardRenderResponse,
  TClipWizardValidateRequest,
  TClipWizardValidateResponse,
  TClipWizardScenePromptRequest,
  TClipWizardScenePromptResponse,
  TClipWizardSceneSvgRequest,
  TClipWizardSceneSvgResponse,
  TClipWizardSceneUploadRequest,
  TClipWizardSceneUploadResponse,
  TClipWizardVoiceUploadRequest,
  TClipWizardVoiceUploadResponse,
  TClipWizardStyleSampleRequest,
  TClipWizardStyleSampleResponse,
  TClipWizardTextPreviewRequest,
  TClipWizardTextPreviewResponse,
  TClipWizardVoiceSampleRequest,
  TClipWizardVoiceSampleResponse,
} from 'librechat-data-provider';
import type { QueryObserverResult, UseMutationResult } from '@tanstack/react-query';

/** What the clip wizard offers this user; an error carries a stable code (see `clipWizardErrorCode`). */
export const useClipWizardConfigQuery = (
  enabled = true,
): QueryObserverResult<TClipWizardConfigResponse> =>
  useQuery<TClipWizardConfigResponse>(
    [QueryKeys.clipWizardConfig],
    () => dataService.getClipWizardConfig(),
    {
      enabled,
      staleTime: 60_000,
      refetchOnWindowFocus: false,
      retry: false,
      /** While an image model's sample is still being made, ask again so it shows up unprompted */
      refetchInterval: (data) =>
        data?.imageModels.some((model) => model.samplePending === true) ? 20_000 : false,
    },
  );

export const useValidateClipStoryboardMutation = (): UseMutationResult<
  TClipWizardValidateResponse,
  unknown,
  TClipWizardValidateRequest
> =>
  useMutation([MutationKeys.clipWizardValidate], (payload: TClipWizardValidateRequest) =>
    dataService.validateClipWizardStoryboard(payload),
  );

export const useClipVoiceSampleMutation = (): UseMutationResult<
  TClipWizardVoiceSampleResponse,
  unknown,
  TClipWizardVoiceSampleRequest
> =>
  useMutation([MutationKeys.clipWizardVoiceSample], (payload: TClipWizardVoiceSampleRequest) =>
    dataService.getClipWizardVoiceSample(payload),
  );

/** The optimized reading of a text, shown before any voice speaks it. */
export const useClipTtsTextMutation = (): UseMutationResult<
  TClipWizardTextPreviewResponse,
  unknown,
  TClipWizardTextPreviewRequest
> =>
  useMutation([MutationKeys.clipWizardTtsText], (payload: TClipWizardTextPreviewRequest) =>
    dataService.previewClipWizardTtsText(payload),
  );

export const useStartClipRenderMutation = (): UseMutationResult<
  TClipWizardRenderResponse,
  unknown,
  TClipWizardRenderRequest
> =>
  useMutation([MutationKeys.clipWizardRender], (payload: TClipWizardRenderRequest) =>
    dataService.startClipWizardRender(payload),
  );

/** The model writes a storyboard from a topic; charged only after a usable result. */
export const useDraftClipWizardMutation = (
  /** Hook-level callbacks still run when the step that started the draft has been left */
  options?: {
    onSuccess?: (data: TClipWizardDraftResponse) => void;
    onError?: (error: unknown) => void;
  },
): UseMutationResult<TClipWizardDraftResponse, unknown, TClipWizardDraftRequest> =>
  useMutation(
    [MutationKeys.clipWizardDraft],
    (payload: TClipWizardDraftRequest) => dataService.draftClipWizardStoryboard(payload),
    options,
  );

/** One turn of the in-wizard chat; the reply may carry an edited storyboard. */
export const useChatClipWizardMutation = (): UseMutationResult<
  TClipWizardChatResponse,
  unknown,
  TClipWizardChatRequest
> =>
  useMutation([MutationKeys.clipWizardChat], (payload: TClipWizardChatRequest) =>
    dataService.chatClipWizard(payload),
  );

/** The model changes one part of the storyboard; charged only after a usable result. */
export const useEditClipWizardMutation = (): UseMutationResult<
  TClipWizardEditResponse,
  unknown,
  TClipWizardEditRequest
> =>
  useMutation([MutationKeys.clipWizardEdit], (payload: TClipWizardEditRequest) =>
    dataService.editClipWizard(payload),
  );

/** What the render would cost; nothing is charged or held. */
export const useEstimateClipWizardMutation = (): UseMutationResult<
  TClipWizardEstimateResponse,
  unknown,
  TClipWizardEstimateRequest
> =>
  useMutation([MutationKeys.clipWizardEstimate], (payload: TClipWizardEstimateRequest) =>
    dataService.estimateClipWizard(payload),
  );

/**
 * A picture of a built-in style or an AI image model. The server keeps it, so it is asked for once
 * per visit; an image model without a stored sample answers `no_sample` and is never made.
 */
export const useClipStyleSampleQuery = (
  payload: TClipWizardStyleSampleRequest,
  enabled = true,
): QueryObserverResult<TClipWizardStyleSampleResponse> =>
  useQuery<TClipWizardStyleSampleResponse>(
    [QueryKeys.clipWizardStyleSample, payload.kind, payload.id],
    () => dataService.getClipWizardStyleSample(payload),
    {
      enabled,
      staleTime: Infinity,
      cacheTime: Infinity,
      refetchOnWindowFocus: false,
      retry: false,
    },
  );

/** Key frames of the storyboard before the full render; nothing is charged. */
export const usePreviewClipWizardMutation = (): UseMutationResult<
  TClipWizardPreviewResponse,
  unknown,
  TClipWizardPreviewRequest
> =>
  useMutation([MutationKeys.clipWizardPreview], (payload: TClipWizardPreviewRequest) =>
    dataService.previewClipWizard(payload),
  );

/** The model writes a picture description from a scene and its neighbours; charged after a usable answer. */
export const useScenePromptClipWizardMutation = (): UseMutationResult<
  TClipWizardScenePromptResponse,
  unknown,
  TClipWizardScenePromptRequest
> =>
  useMutation([MutationKeys.clipWizardScenePrompt], (payload: TClipWizardScenePromptRequest) =>
    dataService.scenePromptClipWizard(payload),
  );

/** The model draws one scene picture as SVG; charged only after a usable result. */
export const useSceneSvgClipWizardMutation = (): UseMutationResult<
  TClipWizardSceneSvgResponse,
  unknown,
  TClipWizardSceneSvgRequest
> =>
  useMutation([MutationKeys.clipWizardSceneSvg], (payload: TClipWizardSceneSvgRequest) =>
    dataService.sceneSvgClipWizard(payload),
  );

/** The user's own png, jpeg or webp for a scene, saved as their file. */
export const useSceneUploadClipWizardMutation = (): UseMutationResult<
  TClipWizardSceneUploadResponse,
  unknown,
  TClipWizardSceneUploadRequest
> =>
  useMutation([MutationKeys.clipWizardSceneUpload], (payload: TClipWizardSceneUploadRequest) =>
    dataService.sceneUploadClipWizard(payload),
  );

/** The user's own narration audio, saved as their file; the server reads its length. */
export const useVoiceUploadClipWizardMutation = (): UseMutationResult<
  TClipWizardVoiceUploadResponse,
  unknown,
  TClipWizardVoiceUploadRequest
> =>
  useMutation([MutationKeys.clipWizardVoiceUpload], (payload: TClipWizardVoiceUploadRequest) =>
    dataService.voiceUploadClipWizard(payload),
  );
