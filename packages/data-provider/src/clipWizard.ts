import { z } from 'zod';

/** Stable codes the clip wizard endpoints answer with (`{ error: { code } }`); the UI maps each to copy. */
export const CLIP_WIZARD_ERROR_CODES = [
  'wizard_disabled',
  'not_allowed',
  'insufficient_credit',
  'provider_failed',
  'no_sample',
  'invalid_request',
  'invalid_storyboard',
  'busy',
  'unavailable',
  'cap_exceeded',
  'model_unavailable',
  'script_too_long',
  'topic_too_long',
  'invalid_image',
  'invalid_audio',
  'not_found',
  'project_limit',
  'version_conflict',
  'server_error',
] as const;

export type TClipWizardErrorCode = (typeof CLIP_WIZARD_ERROR_CODES)[number];

/** Who may open the wizard: everyone, or the users media generation is open to (a pack, an admin). */
export const clipWizardAccessSchema = z.enum(['everyone', 'pack']);

/** `clipTools.wizard`: the dedicated clip builder page. */
export const clipWizardConfigSchema = z.object({
  /** Turns the wizard page and its endpoints on */
  enabled: z.boolean().default(false),
  /** `pack` follows `mediaGeneration` (`paidOnly`, pack `grants.media`) through the same access check */
  access: clipWizardAccessSchema.default('pack'),
  /** The model that drafts and edits storyboards (never the Claude time pack) */
  llm: z
    .object({
      /** Custom endpoint whose server key, base URL and price multiplier the calls use */
      endpoint: z.string().min(1).default('OpenRouter'),
      /** Most tokens the model may answer with in one call */
      maxOutputTokens: z.number().int().min(256).max(32_000).default(6_000),
      /** Output token ceiling for a pasted script (the storyboard repeats the whole text); never below `maxOutputTokens` */
      scriptMaxOutputTokens: z.number().int().min(256).max(32_000).default(16_000),
      /** One call's time limit, in milliseconds */
      timeoutMs: z.number().int().min(5_000).max(300_000).default(90_000),
      /** Extra calls that feed the validator's issues back to the model */
      repairAttempts: z.number().int().min(0).max(3).default(1),
      /** Most earlier chat messages sent along with a chat edit */
      chatHistoryTurns: z.number().int().min(1).max(40).default(10),
      /** Longest chat message or topic, in characters */
      maxChatChars: z.number().int().min(200).max(20_000).default(2_000),
      /** Longest script a user may paste in «my text» mode, in characters (topics keep `maxChatChars`) */
      maxScriptChars: z.number().int().min(200).max(20_000).default(12_000),
    })
    .default({}),
  /** AI images in the wizard: off until the owner turns them on */
  images: z
    .object({
      /** Lets the wizard render AI images (OpenRouter or Higgsfield) even when `aiImages` is off */
      enabled: z.boolean().default(false),
      /** Spending cap for one clip's AI images, in credits; 0 uses `maxAiImages` only */
      maxCreditsPerClip: z.number().int().min(0).max(100_000_000).default(0),
      /**
       * Makes one sample picture per OpenRouter image model in the background, at the platform's
       * cost (never charged to a user). Off by default: nothing is generated until the owner opts in.
       */
      modelSamples: z.boolean().default(false),
    })
    .default({}),
  /** Own pictures for scenes in the wizard; both are off until the owner turns them on */
  sceneImages: z
    .object({
      /** Scenes may carry `{ source: 'svg', svg }`: SVG written by a model, sanitized on the server */
      svg: z.boolean().default(false),
      /** Largest sanitized SVG, in KB */
      maxSvgKb: z.number().int().min(2).max(200).default(60),
      /** Users may upload a png, jpeg or webp for a scene (checked by its bytes) */
      upload: z.boolean().default(false),
      /** Largest upload, in MB (the JSON body limit of the server is 3 MB) */
      maxUploadMb: z.number().int().min(1).max(2).default(2),
    })
    .default({}),
  /** The user's own recorded or uploaded narration instead of a synthetic voice; off until turned on */
  ownVoice: z
    .object({
      enabled: z.boolean().default(false),
      /** Largest audio file, in MB (the JSON body limit of the server is 3 MB, base64 adds a third) */
      maxUploadMb: z.number().int().min(1).max(2).default(2),
      /** Longest audio, in seconds; the clip limit `maxDurationSec` also applies */
      maxSeconds: z.number().int().min(5).max(600).default(90),
      /**
       * Align scene boundaries with speech-to-text word timestamps. Off by default and NOT
       * IMPLEMENTED: no transcription API with word timestamps could be verified (the OpenRouter
       * transcription client returns text only), so turning it on changes nothing yet. Scene timing
       * comes from the user's manual markers, else from the share of text per scene.
       */
      sttAlign: z.boolean().default(false),
    })
    .default({}),
  /** Clip length: decided from the content unless the user sets one */
  duration: z
    .object({
      /** The wizard drafts without a target length until the user sets one; false asks for 30 s */
      auto: z.boolean().default(true),
    })
    .default({}),
  /** Saved multi-part projects: how many one user keeps and for how many days after the last save */
  projects: z
    .object({
      maxPerUser: z.number().int().min(1).max(500).default(20),
      retentionDays: z.number().int().min(1).max(365).default(30),
    })
    .default({}),
  /**
   * Deprecated and ignored: voice samples are always pre-generated at the platform's cost and
   * never charged to a user. Kept so existing configs still parse.
   */
  sampleCharge: z.enum(['platform', 'requester']).default('platform'),
});

export type TClipWizardSettings = z.infer<typeof clipWizardConfigSchema>;

export const clipWizardVoiceSchema = z.object({
  id: z.string(),
  label: z.string(),
  lang: z.enum(['fa', 'en']),
  provider: z.enum(['edge', 'openrouter']),
  model: z.string().optional(),
  /** `free` runs on the render worker; `paid` is charged from credit */
  priceHint: z.enum(['free', 'paid']),
  /** Only paid voices: USD per 1000 characters when the catalogue sets one */
  estimateUsdPerKChar: z.number().optional(),
  /** Whether the voice has a sample to play (every voice, free Edge voices included) */
  hasSample: z.boolean(),
  /** Persian TTS voices: the reading role, performance preset and text mode the catalogue sets */
  personaId: z.string().optional(),
  stylePreset: z.string().optional(),
  textMode: z.enum(['original', 'optimized']).optional(),
});

export type TClipWizardVoice = z.infer<typeof clipWizardVoiceSchema>;

export const clipWizardImageSources = ['builtin', 'openrouter', 'higgsfield'] as const;

export const clipWizardModelSchema = z.object({
  id: z.string(),
  label: z.string(),
  group: z.string().optional(),
});

export type TClipWizardModel = z.infer<typeof clipWizardModelSchema>;

export const clipWizardImageModelSchema = z.object({
  id: z.string(),
  label: z.string(),
  source: z.enum(['openrouter', 'higgsfield']),
  /** Credits one image of this model is estimated at */
  credits: z.number(),
  /** A cached sample image already exists; one is never made on a user's request */
  hasSample: z.boolean().optional(),
  /** Samples are on for this model but none is stored yet (making is in progress or failed and will be retried) */
  samplePending: z.boolean().optional(),
});

export type TClipWizardImageModel = z.infer<typeof clipWizardImageModelSchema>;

/** Bundled background tracks (a drift test keeps this equal to the worker's list) */
export const clipWizardMusicTracks = [
  'ambient',
  'pulse',
  'cinematic',
  'lofi',
  'uplift',
  'suspense',
  'playful',
  'warm',
] as const;

export const clipWizardAspectRatios = ['9:16', '4:5', '1:1', '16:9'] as const;

export const clipWizardConfigResponseSchema = z.object({
  enabled: z.boolean(),
  voices: z.array(clipWizardVoiceSchema),
  /** Models the user may pick to write and edit the storyboard (spec names, not provider ids) */
  models: z.array(clipWizardModelSchema),
  defaultModelId: z.string().nullable(),
  imageModels: z.array(clipWizardImageModelSchema),
  /** Spending cap for one clip's AI images in credits; 0 means only the image count limits it */
  imageCapCredits: z.number(),
  limits: z.object({
    maxDurationSec: z.number(),
    maxScenes: z.number(),
    maxAssetMb: z.number(),
    maxAiImages: z.number(),
    maxChatChars: z.number(),
    /** Longest pasted script, in characters */
    maxScriptChars: z.number(),
  }),
  /** Narration tones the user may pick, apart from the voice (instructions and tags stay on the server) */
  tones: z
    .array(
      z.object({
        id: z.string(),
        label: z.string(),
        /** Voice ids that suit the tone, only those the user may use */
        voices: z.array(z.string()),
        /** Reading speed against a neutral voice; below 1 is slower */
        speed: z.number(),
      }),
    )
    .optional(),
  /** Saved project rules (`clipTools.wizard.projects`) */
  projects: z.object({ maxPerUser: z.number(), retentionDays: z.number() }).optional(),
  /** Whether the length is decided automatically by default (`clipTools.wizard.duration.auto`) */
  duration: z.object({ auto: z.boolean() }).optional(),
  aspectRatios: z.array(z.enum(clipWizardAspectRatios)),
  /** Own pictures for scenes: model-written SVG and uploaded images (both off by default) */
  sceneImages: z.object({
    svg: z.boolean(),
    upload: z.boolean(),
    /** Largest upload, in MB */
    maxUploadMb: z.number(),
  }),
  /** The user's own narration (record or upload); off by default */
  ownVoice: z.object({
    enabled: z.boolean(),
    maxUploadMb: z.number(),
    maxSeconds: z.number(),
  }),
  /** Key-frame previews are on (`clipTools.preview`) */
  preview: z.boolean(),
  /** Background tracks the user may pick; empty when `clipTools.music` is off */
  music: z.array(z.enum(clipWizardMusicTracks)).optional(),
  /** Mood of each listed track (calm, upbeat, ...), for grouping the picker */
  musicCategories: z.record(z.string()).optional(),
  themes: z.array(z.object({ id: z.string(), label: z.string() })),
  imageSources: z.object({
    builtin: z.boolean(),
    stock: z.boolean(),
    /** The stock sources this server can use right now (pexels, unsplash, pixabay, openverse) */
    stockProviders: z.array(z.string()).optional(),
    ai: z.boolean(),
    /** True only when the Higgsfield keys resolve on the server */
    higgsfield: z.boolean(),
  }),
  /**
   * Why a feature is missing, so the page can say so instead of showing nothing. `images` is `off`
   * when the owner has not enabled AI images, `no_models` when they are on but no image model is
   * listed (no image provider key), else `on`. `paidVoicesHidden` is true when paid voices are
   * configured but the speech provider is not. `modelSamples` is the owner's sample lever.
   */
  availability: z
    .object({
      images: z.enum(['off', 'no_models', 'on']),
      modelSamples: z.boolean(),
      paidVoicesHidden: z.boolean(),
    })
    .optional(),
});

export type TClipWizardConfigResponse = z.infer<typeof clipWizardConfigResponseSchema>;

/** One problem in a storyboard: the field path and what is wrong. */
export const clipWizardIssueSchema = z.object({
  field: z.string(),
  message: z.string(),
});

export type TClipWizardIssue = z.infer<typeof clipWizardIssueSchema>;

/** The storyboard as the `create_remotion_clip` tool takes it (title, theme, scenes with narration). */
export const clipWizardStoryboardSchema = z.record(z.unknown());

export type TClipWizardStoryboard = z.infer<typeof clipWizardStoryboardSchema>;

export const clipWizardImagesSchema = z.object({
  source: z.enum(clipWizardImageSources),
  modelId: z.string().min(1).max(120).optional(),
  /** The user's own spending cap for this clip's AI images, in credits */
  maxCredits: z.number().int().min(0).max(100_000_000).optional(),
});

export type TClipWizardImages = z.infer<typeof clipWizardImagesSchema>;

export const clipWizardValidateRequestSchema = z.object({
  storyboard: clipWizardStoryboardSchema,
  images: clipWizardImagesSchema.optional(),
});

export type TClipWizardValidateRequest = z.infer<typeof clipWizardValidateRequestSchema>;

export type TClipWizardValidateResponse =
  | { ok: true; durationSec: number; scenes: number; notes: string[] }
  | { ok: false; issues: TClipWizardIssue[] };

/** Shows what the pronunciation optimization would change in a text, before anything is spoken. */
export const clipWizardTextPreviewRequestSchema = z.object({
  text: z.string().min(1).max(2000),
});

export type TClipWizardTextPreviewRequest = z.infer<typeof clipWizardTextPreviewRequestSchema>;

export type TClipWizardTextPreviewResponse = {
  original: string;
  text: string;
  changes: { rule: string; from: string; to: string }[];
};

export const clipWizardVoiceSampleRequestSchema = z.object({
  voiceId: z.string().min(1).max(60),
  /** A tone to hear the voice in; absent plays the voice as it is */
  toneId: z.string().min(1).max(40).optional(),
});

export type TClipWizardVoiceSampleRequest = z.infer<typeof clipWizardVoiceSampleRequestSchema>;

export type TClipWizardVoiceSampleResponse = {
  voiceId: string;
  mime: string;
  base64: string;
  /** Served from the cache; nothing was charged */
  cached: boolean;
};

/** A sample picture of a built-in style (rendered once from sample text) or of an AI image model. */
export const clipWizardStyleSampleRequestSchema = z.object({
  kind: z.enum(['theme', 'image']),
  id: z.string().min(1).max(120),
});

export type TClipWizardStyleSampleRequest = z.infer<typeof clipWizardStyleSampleRequestSchema>;

export type TClipWizardStyleSampleResponse = {
  kind: 'theme' | 'image';
  id: string;
  mime: string;
  base64: string;
  /** Served from the cache; nothing was charged */
  cached: boolean;
};

/** The user's own narration, by the id of the file `voice-upload` saved for them */
export const clipWizardOwnVoiceSchema = z.object({
  fileId: z.string().min(1).max(100),
  /**
   * Where each scene after the first starts in the audio, in seconds, ascending (scenes minus one
   * values). Absent means the lengths follow each scene's share of the text.
   */
  markers: z.array(z.number().min(0).max(3600)).max(60).optional(),
});

export const clipWizardRenderRequestSchema = z.object({
  storyboard: clipWizardStoryboardSchema,
  settings: z
    .object({
      aspectRatio: z.enum(clipWizardAspectRatios).optional(),
      /** A catalogue voice id; empty or absent renders without narration */
      voiceId: z.string().min(1).max(60).optional(),
      /** A `clipTools.tones` id; absent reads in the voice's own style */
      toneId: z.string().min(1).max(40).optional(),
      /** The user's own narration file (from `voice-upload`); replaces `voiceId` and makes no speech charge */
      ownVoice: clipWizardOwnVoiceSchema.optional(),
      /** Where AI images come from; absent means the deployment's own `aiImages` rule */
      images: clipWizardImagesSchema.optional(),
      /** A bundled track, or `none`; absent keeps the storyboard's own choice */
      music: z.enum([...clipWizardMusicTracks, 'none']).optional(),
      /** Music level, 0 to 1; absent keeps the default (0.22) */
      musicVolume: z.number().min(0).max(1).optional(),
      /** How far the music drops under narration, 0 (not at all) to 1 (silent); absent keeps 0.72 */
      musicDuck: z.number().min(0).max(1).optional(),
    })
    .default({}),
  /** The project part this render is for; its status follows the job */
  project: z
    .object({ id: z.string().min(1).max(40), part: z.number().int().min(1).max(10) })
    .optional(),
});

export type TClipWizardRenderRequest = z.infer<typeof clipWizardRenderRequestSchema>;

/** The job the existing media job endpoints and the MediaJob card poll. */
export type TClipWizardRenderResponse = { jobId: string };

const clipWizardDraftSettingsSchema = z.object({
  aspectRatio: z.enum(clipWizardAspectRatios).optional(),
  targetDurationSec: z.number().min(5).max(300).optional(),
  language: z.enum(['fa', 'en']).optional(),
  /** The narration tone, so the drafted length follows its reading speed */
  toneId: z.string().min(1).max(40).optional(),
});

/** Key frames of the storyboard before the full render; nothing is charged. */
export const clipWizardPreviewRequestSchema = z.object({
  storyboard: clipWizardStoryboardSchema,
  settings: z
    .object({
      aspectRatio: z.enum(clipWizardAspectRatios).optional(),
      images: clipWizardImagesSchema.optional(),
    })
    .default({}),
});

export type TClipWizardPreviewRequest = z.infer<typeof clipWizardPreviewRequestSchema>;

export type TClipWizardPreviewResponse = {
  /** One small image per scene from the start, up to `clipTools.previewStills` */
  stills: Array<{ frame: number; mime: string; base64: string }>;
  /** Notes from the render service, for example an image shown as a grey placeholder */
  notes: string[];
};

/** `topic`: the text is a subject to write about; `script`: the user's own text, kept as written. */
export const clipWizardDraftModes = ['topic', 'script'] as const;

export const clipWizardDraftRequestSchema = z.object({
  /** The topic, or the user's script when `mode` is `script` */
  topic: z.string().trim().min(3).max(20_000),
  /** Absent means `topic` */
  mode: z.enum(clipWizardDraftModes).optional(),
  /** Script mode, over the duration limit: which part (1-based) of the split script to make */
  part: z.number().int().min(1).max(50).optional(),
  settings: clipWizardDraftSettingsSchema.default({}),
  modelId: z.string().min(1).max(100),
  images: clipWizardImagesSchema.optional(),
});

export type TClipWizardDraftRequest = z.infer<typeof clipWizardDraftRequestSchema>;

/** What became of a pasted script, so the UI can show it when the clip does not hold all of it. */
export type TClipWizardScriptResult = {
  /** Share of the script's words found in the narration, 0 to 100 */
  keptPercent: number;
  /** Estimated spoken length of the text that was drafted, in seconds */
  estimatedSec: number;
  /** Set when only one part of a split script was drafted */
  part?: { index: number; of: number };
};

export type TClipWizardDraftResponse = {
  storyboard: TClipWizardStoryboard;
  /** Present in script mode */
  script?: TClipWizardScriptResult;
  /** Credits actually charged for the call */
  credits: number;
};

export const clipWizardChatMessageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().max(20_000),
});

export type TClipWizardChatMessage = z.infer<typeof clipWizardChatMessageSchema>;

export const clipWizardChatRequestSchema = z.object({
  modelId: z.string().min(1).max(100),
  messages: z.array(clipWizardChatMessageSchema).min(1).max(200),
  storyboard: clipWizardStoryboardSchema,
  topic: z.string().max(20_000).optional(),
  settings: clipWizardDraftSettingsSchema.default({}),
  images: clipWizardImagesSchema.optional(),
});

export type TClipWizardChatRequest = z.infer<typeof clipWizardChatRequestSchema>;

export type TClipWizardChatResponse = {
  reply: string;
  /** The edited storyboard, or null when the model only answered */
  storyboard: TClipWizardStoryboard | null;
  credits: number;
};

export const clipWizardEditSceneFields = [
  'narration',
  'onScreenText',
  'sceneType',
  'scene',
] as const;

/** What an AI edit may change: one field of one scene, one whole scene, or the whole storyboard. */
export const clipWizardEditTargetSchema = z.union([
  z.object({
    kind: z.enum(clipWizardEditSceneFields),
    scene: z.number().int().min(0).max(199),
  }),
  z.object({ kind: z.literal('storyboard') }),
]);

export type TClipWizardEditTarget = z.infer<typeof clipWizardEditTargetSchema>;

export const clipWizardEditRequestSchema = z.object({
  modelId: z.string().min(1).max(100),
  target: clipWizardEditTargetSchema,
  instruction: z.string().trim().min(1).max(20_000),
  storyboard: clipWizardStoryboardSchema,
  topic: z.string().max(20_000).optional(),
  settings: clipWizardDraftSettingsSchema.default({}),
  images: clipWizardImagesSchema.optional(),
});

export type TClipWizardEditRequest = z.infer<typeof clipWizardEditRequestSchema>;

export type TClipWizardEditResponse = {
  /** The storyboard with only the target changed */
  storyboard: TClipWizardStoryboard;
  /** A short note from the model about the change */
  reply: string;
  credits: number;
};

export const clipWizardEstimateRequestSchema = z.object({
  storyboard: clipWizardStoryboardSchema,
  settings: z
    .object({
      aspectRatio: z.enum(clipWizardAspectRatios).optional(),
      voiceId: z.string().min(1).max(60).optional(),
      toneId: z.string().min(1).max(40).optional(),
      ownVoice: clipWizardOwnVoiceSchema.optional(),
      images: clipWizardImagesSchema.optional(),
    })
    .default({}),
});

export type TClipWizardEstimateRequest = z.infer<typeof clipWizardEstimateRequestSchema>;

export type TClipWizardEstimateResponse =
  | {
      ok: true;
      items: { narrationCredits: number; imageCredits: number };
      imageCount: number;
      totalCredits: number;
      /** Clip length and the assumed render time, an estimate and not a promise */
      render: {
        durationSec: number;
        estimatedSec: number;
        timeoutSec: number;
        /** The estimate is within the render budget */
        fits: boolean;
      };
      /** Seconds the narration takes to say, each line with its scene pad, from the shared speech-rate helper */
      narrationSec?: number;
      /** The cap that applies to the images, in credits, when there is one */
      capCredits?: number;
    }
  | { ok: false; issues: TClipWizardIssue[] };

/** What an over-long script came to, sent with `script_too_long` so the UI can offer the options. */
export type TClipWizardScriptLimits = {
  /** Estimated spoken length of the whole script, in seconds */
  estimatedSec: number;
  /** The clip length limit the script exceeds */
  maxDurationSec: number;
  /** How many parts the script splits into, each within the limit */
  parts: number;
};

export type TClipWizardError = { error: { code: TClipWizardErrorCode } };

/** One scene picture the model draws as SVG; the server sanitizes it before it is returned. */
export const clipWizardSceneSvgRequestSchema = z.object({
  modelId: z.string().min(1).max(100),
  prompt: z.string().trim().min(1).max(2_000),
  aspectRatio: z.enum(clipWizardAspectRatios).optional(),
  /** Ask for a gently animated SVG (SMIL or CSS from the allowlist) */
  animated: z.boolean().optional(),
});

export type TClipWizardSceneSvgRequest = z.infer<typeof clipWizardSceneSvgRequestSchema>;

export type TClipWizardSceneSvgResponse = {
  /** Sanitized SVG markup, to be shown only as an image (never as inline HTML) */
  svg: string;
  credits: number;
};

/** A picture description the model writes from a scene and its neighbours (the user asks for it). */
export const clipWizardScenePromptRequestSchema = z.object({
  modelId: z.string().min(1).max(100),
  storyboard: clipWizardStoryboardSchema,
  scene: z.number().int().min(0).max(199),
  /** Which kind of picture the description is for; it only shapes the wording */
  kind: z.enum(['svg', 'ai']).optional(),
});

export type TClipWizardScenePromptRequest = z.infer<typeof clipWizardScenePromptRequestSchema>;

export type TClipWizardScenePromptResponse = {
  /** A picture description for the scene, plain text */
  prompt: string;
  credits: number;
};

/** The user's own picture for a scene; the bytes decide the type, the claimed mime is ignored. */
export const clipWizardSceneUploadRequestSchema = z.object({
  /** Base64 of the file (the JSON body limit applies) */
  base64: z.string().min(16).max(4_000_000),
  filename: z.string().max(200).optional(),
});

export type TClipWizardSceneUploadRequest = z.infer<typeof clipWizardSceneUploadRequestSchema>;

export type TClipWizardSceneUploadResponse = {
  /** The owner's file id, used as `{ source: 'file', file_id }` */
  fileId: string;
  mime: string;
};

/** The user's own narration; the bytes decide the type, the claimed mime is ignored. */
export const clipWizardVoiceUploadRequestSchema = z.object({
  /** Base64 of the audio file (the JSON body limit applies) */
  base64: z.string().min(16).max(4_000_000),
});

export type TClipWizardVoiceUploadRequest = z.infer<typeof clipWizardVoiceUploadRequestSchema>;

export type TClipWizardVoiceUploadResponse = {
  /** The owner's file id, sent back as `settings.ownVoice.fileId` */
  fileId: string;
  mime: string;
  /** Length read from the file itself, in seconds */
  durationSec: number;
};
