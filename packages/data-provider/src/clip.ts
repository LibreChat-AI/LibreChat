import { z } from 'zod';
import { clipWizardConfigSchema } from './clipWizard';
import { clipToneSchema, DEFAULT_CLIP_TONES } from './clipTone';

/** In-chat tool that builds a storyboard motion clip on the HiveGPT Remotion worker. */
export enum ClipTools {
  clip = 'create_remotion_clip',
}

export const CLIP_TOOL_NAMES: readonly string[] = Object.values(ClipTools);

/** Deployment skills that declare the clip tool. */
export const CLIP_TOOL_SKILLS: Readonly<Record<ClipTools, readonly string[]>> = {
  [ClipTools.clip]: ['clip-builder'],
};

/** The file context generated clip files are stored under. */
export const CLIP_FILE_CONTEXT = 'clip_generation';

/** Key of the files a clip tool saved, on its tool artifact. */
export const CLIP_ARTIFACT_KEY = 'clip_files';

/**
 * Longest clip any deployment may allow, in seconds. Raised from 180 to 300; the default clip
 * length stays 90 and an owner opts in per deployment (`maxDurationSec`, with `renderTimeoutSec`).
 */
export const CLIP_HARD_MAX_DURATION_SEC = 300;

/** One narration voice the clip builder offers (a row of the `clipTools.voices` catalogue). */
export const clipVoiceSchema = z
  .object({
    /** Id the model passes as `audio.voice` */
    id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{1,59}$/),
    /** Persian name the user picks by */
    label: z.string().min(1).max(60),
    lang: z.enum(['fa', 'en']),
    /** `edge` runs on the render worker; `openrouter` goes through `media.speech` and is billed */
    provider: z.enum(['edge', 'openrouter']),
    /** Edge voice name (fa-IR-DilaraNeural), or the provider's voice (Kore) */
    voice: z.string().min(1).max(60),
    /** Speech model, required for `openrouter` */
    model: z.string().min(1).max(100).optional(),
    /** Audio format the model returns; `media.speech.format` when unset (`pcm` is saved as WAV) */
    format: z.enum(['mp3', 'wav', 'pcm']).optional(),
    /** USD held and assumed per 1000 characters when the provider reports no cost; `media.speech.estimateUsd` per call when unset */
    estimateUsdPerKChar: z.number().min(0).max(100).optional(),
    /**
     * Persian TTS models only (`google/gemini-3.8-flash-tts`, `google/gemini-3.8-flash-lite-tts`,
     * `elevenlabs/eleven-v4`, `elevenlabs/eleven-v4-turbo`): the product persona (an optional
     * reading role), the performance preset and the text mode. Combinations the model does not
     * support are refused with a message, never changed.
     */
    personaId: z
      .enum(['support_agent', 'documentary_narrator', 'friendly_host', 'storyteller'])
      .optional(),
    stylePreset: z.enum(['neutral', 'warm', 'curious', 'dramatic', 'whisper']).optional(),
    /** `optimized` rewrites numbers, times, dates and ticket numbers for clearer reading; `original` speaks the text as written */
    textMode: z.enum(['original', 'optimized']).optional(),
  })
  .refine((entry) => entry.provider !== 'openrouter' || Boolean(entry.model), {
    message: 'model is required for the openrouter provider',
    path: ['model'],
  });

export type TClipVoice = z.infer<typeof clipVoiceSchema>;

/** The narration voices offered when `clipTools.voices` is not set (Edge, as before). */
export const DEFAULT_CLIP_VOICES: TClipVoice[] = [
  {
    id: 'fa-IR-DilaraNeural',
    label: 'دیلارا',
    lang: 'fa',
    provider: 'edge',
    voice: 'fa-IR-DilaraNeural',
  },
  {
    id: 'fa-IR-FaridNeural',
    label: 'فرید',
    lang: 'fa',
    provider: 'edge',
    voice: 'fa-IR-FaridNeural',
  },
  {
    id: 'en-US-JennyNeural',
    label: 'جنی',
    lang: 'en',
    provider: 'edge',
    voice: 'en-US-JennyNeural',
  },
];

export const clipToolsSchema = z.object({
  /** Storyboard motion clips from the «کلیپ‌ساز» row */
  clip: z.boolean().default(true),
  /** Longest clip, in seconds (hard cap 300) */
  maxDurationSec: z.number().int().min(5).max(CLIP_HARD_MAX_DURATION_SEC).default(90),
  /** Short side of the output in pixels (9:16 at 720 is 720×1280). Keep 720 to limit load. */
  height: z.number().int().min(360).max(1080).default(720),
  /** Most scenes in one storyboard */
  maxScenes: z.number().int().min(1).max(30).default(20),
  /** Clip jobs one user may have rendering or waiting at once */
  maxJobsPerUser: z.number().int().min(1).max(5).default(1),
  /** Render budget per clip on the worker, in seconds (sent with each job) */
  renderTimeoutSec: z.number().int().min(60).max(1800).default(600),
  /**
   * Assumed render seconds per second of clip, for the wizard's time estimate (an assumption, not
   * a measurement: time a real render on the worker and set it). A clip whose estimate is over
   * `renderTimeoutSec` is flagged before the user renders.
   */
  renderSecPerClipSec: z.number().min(0.1).max(60).default(2),
  /** How long a job may wait in the worker queue before it is given up, in seconds */
  queueTimeoutSec: z.number().int().min(60).max(3600).default(900),
  /** Key-frame previews (renderStill) the model may ask for before the full render */
  preview: z.boolean().default(true),
  /** How long the worker may spend on one preview, in seconds (it stops the render after) */
  previewTimeoutSec: z.number().int().min(10).max(600).default(120),
  /** Most key frames in one preview (one per scene from the start) */
  previewStills: z.number().int().min(1).max(30).default(6),
  /**
   * Images and audio one clip may send to the worker, in MB of file bytes. The worker's body
   * limit (REMOTION_BODY_LIMIT_MB, 80) counts base64, a third larger; keep this under 3/4 of it.
   */
  maxAssetMb: z.number().int().min(1).max(150).default(55),
  /** Times a clip submit is retried after a worker 5xx or a network failure before it fails */
  submitRetries: z.number().int().min(0).max(10).default(3),
  /** Narration with word-synced captions */
  captions: z.boolean().default(true),
  /** Narration voices the user may pick from; the first entry of the clip's language is the default */
  voices: z.array(clipVoiceSchema).min(1).max(30).default(DEFAULT_CLIP_VOICES),
  /**
   * Narration tones, separate from the voice: each carries a Persian Gemini instruction, an
   * ElevenLabs v4 tag, suggested voice ids and a speed factor for the duration estimate.
   */
  tones: z.array(clipToneSchema).max(30).default(DEFAULT_CLIP_TONES),
  /** Bundled CC0 background music with ducking under narration */
  music: z.boolean().default(true),
  /** AI images generated for a clip (opt-in per storyboard), charged like the image tool */
  aiImages: z.boolean().default(false),
  /** Most AI images in one clip */
  maxAiImages: z.number().int().min(1).max(8).default(3),
  /** Pexels stock photos, only when the server has PEXELS_API_KEY */
  stockImages: z.boolean().default(true),
  /** Most stock photos in one clip */
  maxStockImages: z.number().int().min(1).max(12).default(6),
  /**
   * Which stock sources a clip may use (each also needs `stockImages` and, except Openverse, its
   * key in the environment: PEXELS_API_KEY, UNSPLASH_ACCESS_KEY, PIXABAY_API_KEY). Openverse
   * needs no key and is off by default; only CC0 and public domain results are used.
   */
  stockSources: z
    .object({
      pexels: z.boolean().default(true),
      unsplash: z.boolean().default(true),
      pixabay: z.boolean().default(true),
      openverse: z.boolean().default(false),
    })
    .default({}),
  /** Remotion renders the worker runs at once (informational; the worker reads REMOTION_MAX_CONCURRENT) */
  maxConcurrent: z.number().int().min(1).max(4).default(1),
  /** The dedicated clip builder page (a step-by-step wizard) */
  wizard: clipWizardConfigSchema.default({}),
});

export type TClipToolsConfig = z.infer<typeof clipToolsSchema>;

/** Which clip tools ordinary chats offer, for the composer's «ساختن» row. */
export type TClipToolsStartupConfig = {
  clip: boolean;
  /** The wizard page is on; access is checked by its endpoints */
  wizard?: boolean;
};
