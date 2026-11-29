import type {
  TClipProjectDraftResponse,
  TClipProjectListResponse,
  TClipProjectResponse,
  TClipProjectSeriesResponse,
  TClipWizardChatResponse,
  TClipWizardConfigResponse,
  TClipWizardDraftResponse,
  TClipWizardEditResponse,
  TClipWizardEstimateResponse,
  TClipWizardPreviewResponse,
  TClipWizardScenePromptResponse,
  TClipWizardSceneSvgResponse,
  TClipWizardSceneUploadResponse,
  TClipWizardVoiceUploadResponse,
  TClipWizardStyleSampleResponse,
  TClipWizardRenderResponse,
  TClipWizardValidateResponse,
  TClipWizardVoiceSampleResponse,
  TClipWizardTextPreviewResponse,
} from 'librechat-data-provider';
import type { ClipWizardDeps, WizardReply, WizardErrorBody } from './types';
import type { ServerRequest } from '~/types';
import { draftStoryboard, chatStoryboard } from './draft';
import { editStoryboard } from './edit';
import {
  createProject,
  createSeries,
  deleteProject,
  draftProjectPart,
  listProjects,
  readProject,
  saveProject,
} from './projects';
import { validateWizardStoryboard } from './validate';
import { previewWizardStoryboard } from './preview';
import { createStyleSampler } from './styleSample';
import { createModelSampler } from './modelSample';
import { generateSceneSvg, generateScenePrompt, uploadSceneImage } from './sceneImage';
import { uploadOwnVoice } from './ownVoice';
import { estimateStoryboard } from './estimate';
import { createVoiceSampler } from './sample';
import { previewTtsText } from './ttsText';
import { startWizardRender } from './render';
import { getWizardConfig } from './config';

export type { ClipWizardDeps, ClipProjectStore, WizardReply, WizardErrorBody } from './types';
export { createWizardLlm } from './llm';
export type { WizardLlm, WizardLlmDeps } from './llm';

/** The clip wizard's endpoint handlers, bound to the host's storage, jobs and billing. */
export interface ClipWizard {
  config: (req: ServerRequest) => Promise<WizardReply<TClipWizardConfigResponse | WizardErrorBody>>;
  validate: (
    req: ServerRequest,
  ) => Promise<WizardReply<TClipWizardValidateResponse | WizardErrorBody>>;
  voiceSample: (
    req: ServerRequest,
  ) => Promise<WizardReply<TClipWizardVoiceSampleResponse | WizardErrorBody>>;
  styleSample: (
    req: ServerRequest,
  ) => Promise<WizardReply<TClipWizardStyleSampleResponse | WizardErrorBody>>;
  textPreview: (
    req: ServerRequest,
  ) => Promise<WizardReply<TClipWizardTextPreviewResponse | WizardErrorBody>>;
  preview: (
    req: ServerRequest,
  ) => Promise<WizardReply<TClipWizardPreviewResponse | WizardErrorBody>>;
  render: (req: ServerRequest) => Promise<WizardReply<TClipWizardRenderResponse | WizardErrorBody>>;
  draft: (req: ServerRequest) => Promise<WizardReply<TClipWizardDraftResponse | WizardErrorBody>>;
  chat: (req: ServerRequest) => Promise<WizardReply<TClipWizardChatResponse | WizardErrorBody>>;
  edit: (req: ServerRequest) => Promise<WizardReply<TClipWizardEditResponse | WizardErrorBody>>;
  estimate: (
    req: ServerRequest,
  ) => Promise<WizardReply<TClipWizardEstimateResponse | WizardErrorBody>>;
  scenePrompt: (
    req: ServerRequest,
  ) => Promise<WizardReply<TClipWizardScenePromptResponse | WizardErrorBody>>;
  sceneSvg: (
    req: ServerRequest,
  ) => Promise<WizardReply<TClipWizardSceneSvgResponse | WizardErrorBody>>;
  sceneUpload: (
    req: ServerRequest,
  ) => Promise<WizardReply<TClipWizardSceneUploadResponse | WizardErrorBody>>;
  voiceUpload: (
    req: ServerRequest,
  ) => Promise<WizardReply<TClipWizardVoiceUploadResponse | WizardErrorBody>>;
  projects: {
    list: (req: ServerRequest) => Promise<WizardReply<TClipProjectListResponse | WizardErrorBody>>;
    create: (req: ServerRequest) => Promise<WizardReply<TClipProjectResponse | WizardErrorBody>>;
    series: (
      req: ServerRequest,
    ) => Promise<WizardReply<TClipProjectSeriesResponse | WizardErrorBody>>;
    read: (req: ServerRequest) => Promise<WizardReply<TClipProjectResponse | WizardErrorBody>>;
    save: (req: ServerRequest) => Promise<WizardReply<TClipProjectResponse | WizardErrorBody>>;
    draft: (
      req: ServerRequest,
    ) => Promise<WizardReply<TClipProjectDraftResponse | WizardErrorBody>>;
    remove: (req: ServerRequest) => Promise<WizardReply<{ ok: true } | WizardErrorBody>>;
  };
}

export function createClipWizard(deps: ClipWizardDeps): ClipWizard {
  const sampler = createVoiceSampler();
  const models = createModelSampler();
  const styles = createStyleSampler(models);
  return {
    config: async (req: ServerRequest) => {
      const reply = await getWizardConfig(req, deps);
      if (reply.status === 200) {
        /** Not awaited: the samples are made in the background and never fail the request. */
        void sampler.warm(req, deps);
        void styles.warm(req, deps);
        void models.warm(req, deps);
        const body = reply.body as TClipWizardConfigResponse;
        if (body.imageModels.length > 0) {
          /** Only stored samples are marked ready; none is ever made here. */
          const have = await models
            .status(
              req,
              deps,
              body.imageModels.map((model) => model.id),
            )
            .catch(() => new Map<string, 'ready' | 'pending'>());
          body.imageModels = body.imageModels.map((model) => {
            const state = have.get(model.id);
            return state === 'ready'
              ? { ...model, hasSample: true }
              : state === 'pending'
                ? { ...model, samplePending: true }
                : model;
          });
        }
      }
      return reply;
    },
    validate: (req: ServerRequest) => validateWizardStoryboard(req, deps),
    voiceSample: (req: ServerRequest) => sampler.sample(req, deps),
    styleSample: (req: ServerRequest) => styles.sample(req, deps),
    textPreview: (req: ServerRequest) => previewTtsText(req, deps),
    preview: (req: ServerRequest) => previewWizardStoryboard(req, deps),
    render: (req: ServerRequest) => startWizardRender(req, deps),
    draft: (req: ServerRequest) => draftStoryboard(req, deps),
    chat: (req: ServerRequest) => chatStoryboard(req, deps),
    edit: (req: ServerRequest) => editStoryboard(req, deps),
    estimate: (req: ServerRequest) => estimateStoryboard(req, deps),
    scenePrompt: (req: ServerRequest) => generateScenePrompt(req, deps),
    sceneSvg: (req: ServerRequest) => generateSceneSvg(req, deps),
    sceneUpload: (req: ServerRequest) => uploadSceneImage(req, deps),
    voiceUpload: (req: ServerRequest) => uploadOwnVoice(req, deps),
    projects: {
      list: (req: ServerRequest) => listProjects(req, deps),
      create: (req: ServerRequest) => createProject(req, deps),
      series: (req: ServerRequest) => createSeries(req, deps),
      read: (req: ServerRequest) => readProject(req, deps),
      save: (req: ServerRequest) => saveProject(req, deps),
      draft: (req: ServerRequest) => draftProjectPart(req, deps),
      remove: (req: ServerRequest) => deleteProject(req, deps),
    },
  };
}
