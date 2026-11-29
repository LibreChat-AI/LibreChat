import { z } from 'zod';
import {
  clipWizardAspectRatios,
  clipWizardImagesSchema,
  clipWizardStoryboardSchema,
} from './clipWizard';

/**
 * Defaults of the project rules. `clipTools.wizard.projects` sets the live values (`maxPerUser`,
 * `retentionDays`) and the wizard config response carries them to the UI; `maxParts` is fixed.
 */
export const CLIP_PROJECT_LIMITS = { maxProjects: 20, retentionDays: 30, maxParts: 10 } as const;

export const clipProjectPartStatuses = ['empty', 'drafted', 'rendering', 'done', 'failed'] as const;

/** Settings every part of a project shares. */
export const clipProjectSettingsSchema = z.object({
  aspectRatio: z.enum(clipWizardAspectRatios).optional(),
  voiceId: z.string().max(60).optional(),
  toneId: z.string().max(40).optional(),
  music: z.string().max(40).optional(),
  musicVolume: z.number().min(0).max(1).optional(),
  musicDuck: z.number().min(0).max(1).optional(),
  modelId: z.string().max(100).optional(),
  images: clipWizardImagesSchema.optional(),
  durationMode: z.enum(['auto', 'manual']).optional(),
  targetDurationSec: z.number().min(5).max(300).optional(),
});

export type TClipProjectSettings = z.infer<typeof clipProjectSettingsSchema>;

export type TClipProjectPart = {
  index: number;
  title?: string;
  outline?: string;
  /** Only on a single project read, never in the list */
  storyboard?: Record<string, unknown>;
  status: (typeof clipProjectPartStatuses)[number];
  jobId?: string;
  fileId?: string;
};

export type TClipProject = {
  id: string;
  title: string;
  source: string;
  mode: 'topic' | 'script';
  settings: TClipProjectSettings;
  continuity: string;
  parts: TClipProjectPart[];
  version: number;
  createdAt?: string;
  updatedAt?: string;
  expiresAt: string;
};

export type TClipProjectSummary = {
  id: string;
  title: string;
  mode: 'topic' | 'script';
  parts: number;
  doneParts: number;
  updatedAt?: string;
  expiresAt: string;
};

export type TClipProjectListResponse = { projects: TClipProjectSummary[] };
export type TClipProjectResponse = { project: TClipProject };

/** A single clip from a topic or a script the user has already written (or an existing storyboard). */
export const clipProjectCreateRequestSchema = z.object({
  title: z.string().trim().min(1).max(200),
  source: z.string().trim().min(1).max(20_000),
  mode: z.enum(['topic', 'script']).default('topic'),
  settings: clipProjectSettingsSchema.default({}),
  storyboard: clipWizardStoryboardSchema.optional(),
});

export type TClipProjectCreateRequest = z.input<typeof clipProjectCreateRequestSchema>;

/** «Split this topic into N short clips»: the model plans the parts. */
export const clipProjectSeriesRequestSchema = z.object({
  topic: z.string().trim().min(3).max(20_000),
  parts: z.number().int().min(2).max(CLIP_PROJECT_LIMITS.maxParts),
  modelId: z.string().min(1).max(100),
  settings: clipProjectSettingsSchema.default({}),
});

export type TClipProjectSeriesRequest = z.input<typeof clipProjectSeriesRequestSchema>;
export type TClipProjectSeriesResponse = { project: TClipProject; credits: number };

/** An autosave: made from `version`, it changes shared fields and at most one part's storyboard. */
export const clipProjectSaveRequestSchema = z.object({
  version: z.number().int().min(1),
  title: z.string().trim().min(1).max(200).optional(),
  source: z.string().trim().min(1).max(20_000).optional(),
  settings: clipProjectSettingsSchema.optional(),
  part: z
    .object({
      index: z.number().int().min(1).max(CLIP_PROJECT_LIMITS.maxParts),
      storyboard: clipWizardStoryboardSchema,
      title: z.string().trim().min(1).max(200).optional(),
    })
    .optional(),
});

export type TClipProjectSaveRequest = z.input<typeof clipProjectSaveRequestSchema>;

/** Draft part `n`, continuing from the summary of the parts before it. */
export const clipProjectDraftRequestSchema = z.object({
  modelId: z.string().min(1).max(100),
  settings: clipProjectSettingsSchema.default({}),
});

export type TClipProjectDraftRequest = z.input<typeof clipProjectDraftRequestSchema>;
export type TClipProjectDraftResponse = { project: TClipProject; credits: number };

/** A render started for a part of a project (sent with the render request). */
export const clipProjectRenderRefSchema = z.object({
  id: z.string().min(1).max(40),
  part: z.number().int().min(1).max(CLIP_PROJECT_LIMITS.maxParts),
});
