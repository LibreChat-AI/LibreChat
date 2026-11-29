import type {
  TClipWizardErrorCode,
  TClipWizardIssue,
  TClipWizardScriptLimits,
} from 'librechat-data-provider';
import type { ClipNarrationService } from '../narration';
import type { WorkerJobRequest } from '../scene';
import type { ClipProjectMethods, MediaJobRecord } from '@librechat/data-schemas';
import type { ServerRequest } from '~/types';
import type { ClipStartDeps } from '../start';
import type { WorkerStill } from '../client';
import type { WizardLlm } from './llm';

/** What a handler answers: the host sends `body` as JSON with `status`. */
export interface WizardReply<T = unknown> {
  status: number;
  body: T;
}

export type WizardErrorBody = {
  error: { code: TClipWizardErrorCode };
  issues?: TClipWizardIssue[];
  /** With `script_too_long`: how far over the limit the script is and the ways out */
  script?: TClipWizardScriptLimits;
};

/** Where voice samples are kept across restarts (a data-schemas collection); memory when absent. */
export interface ClipVoiceSampleStore {
  find: (key: string) => Promise<{ mime: string; base64: string } | null>;
  save: (sample: { key: string; mime: string; base64: string }) => Promise<void>;
}

/** Where image model sample pictures and their failure state are kept (a data-schemas collection); memory when absent. */
export interface ClipModelSampleStore {
  find: (modelId: string) => Promise<{
    mime?: string;
    base64?: string;
    failures: number;
    retryAt?: number;
  } | null>;
  save: (sample: { modelId: string; mime: string; base64: string }) => Promise<void>;
  recordFailure: (modelId: string, failureCode: string, retryAt: number) => Promise<void>;
}

/** Where saved projects live (the data-schemas `ClipProject` methods); the project endpoints answer `unavailable` without it. */
export type ClipProjectStore = Pick<
  ClipProjectMethods,
  | 'listClipProjects'
  | 'countClipProjects'
  | 'createClipProject'
  | 'findClipProjectForUser'
  | 'saveClipProject'
  | 'updateClipProjectPart'
  | 'deleteClipProject'
>;

export interface ClipWizardDeps extends ClipStartDeps {
  /** Saved multi-part projects; absent when not wired */
  projects?: ClipProjectStore;
  /** A render job when it belongs to the user (refreshes a project part's status) */
  findMediaJob?: (jobId: string, userId: string) => Promise<MediaJobRecord | null>;
  /** The sample voice and charging; the wizard needs it for paid voices */
  narration?: ClipNarrationService;
  /** The model calls behind draft and chat; absent when not wired */
  llm?: WizardLlm;
  findBalanceByUser: (userId: string) => Promise<{ packId?: string | null } | null>;
  env?: Record<string, string | undefined>;
  /** The persisted voice sample store; samples live in process memory only when absent */
  voiceSamples?: ClipVoiceSampleStore;
  /** Saves a user's uploaded picture as their own file (owner-scoped); absent when not wired */
  saveUpload?: (
    req: ServerRequest,
    file: { buffer: Buffer; type: string; filename: string },
  ) => Promise<{ file_id: string }>;
  /** The persisted image model sample store; process memory only when absent */
  modelSamples?: ClipModelSampleStore;
  /** Renders key frames on the render worker (`POST /stills`); the worker client when absent */
  stills?: (input: WorkerJobRequest) => Promise<{ stills: WorkerStill[]; warnings: string[] }>;
  /** Speaks a free (Edge) sample line; the render worker's `/tts-sample` when absent */
  speakEdge?: (input: {
    text: string;
    lang: 'fa' | 'en';
    voice?: string;
  }) => Promise<{ mime: string; base64: string }>;
}

export const STATUS: Record<TClipWizardErrorCode, number> = {
  wizard_disabled: 403,
  not_allowed: 403,
  insufficient_credit: 402,
  provider_failed: 502,
  no_sample: 422,
  invalid_request: 400,
  invalid_storyboard: 422,
  busy: 429,
  unavailable: 503,
  cap_exceeded: 422,
  model_unavailable: 422,
  script_too_long: 422,
  topic_too_long: 422,
  invalid_image: 422,
  invalid_audio: 422,
  not_found: 404,
  project_limit: 409,
  version_conflict: 409,
  server_error: 500,
};

export const fail = (
  code: TClipWizardErrorCode,
  issues?: TClipWizardIssue[],
): WizardReply<WizardErrorBody> => ({
  status: STATUS[code],
  body: { error: { code }, ...(issues ? { issues } : {}) },
});
