import { z } from 'zod';

/** Names of the in-chat media generation tools; the chat model calls them mid-conversation. */
export enum MediaTools {
  image = 'generate_image',
  video = 'generate_video',
  speech = 'generate_speech',
  higgsfield = 'higgsfield_generate',
}

export const MEDIA_TOOL_NAMES: readonly string[] = Object.values(MediaTools);

/** Ledger contexts media generation is charged under. */
export const MEDIA_TRANSACTION_CONTEXTS = {
  image: 'image_generation',
  video: 'video_generation',
  speech: 'speech_generation',
  higgsfield: 'higgsfield_generation',
} as const;

const durationMs = (fallback: number) =>
  z.number().int().min(1_000).max(3_600_000).default(fallback);

/** Image generation through the OpenRouter Image API (`POST /images`). */
export const mediaImageSchema = z.object({
  /** The model used when the user has not picked one */
  model: z.string().min(1),
  /** `512`, `768`, `1K`, `1.5K`, `2K`, `4K`; the provider default when unset */
  resolution: z.string().optional(),
  /** Held before the call so a user cannot overspend; the real cost is charged after. */
  estimateUsd: z.number().min(0).max(100).default(0.1),
  timeoutMs: durationMs(180_000),
  /** Reads the endpoint's image models (`/models?output_modalities=image`) so a user may pick
   *  any of them; off keeps `model` the only one. */
  catalogue: z.boolean().default(false),
  /** Hours between catalogue refreshes */
  refreshHours: z.number().min(1).max(168).default(6),
  /** Models offered first when the user wants Persian text in the picture; `*` matches any run
   *  of characters, e.g. `openai/gpt-image-2*` */
  persianText: z.array(z.string().min(1)).max(50).default([]),
  /** Models never offered, with the same `*` patterns */
  exclude: z.array(z.string().min(1)).max(200).default([]),
  /** Held per model in USD, for models whose catalogue price is per token */
  estimates: z.record(z.string(), z.number().min(0).max(100)).default({}),
  /** Output tokens one picture is assumed to use when only the per-token price is known */
  estimateTokens: z.number().int().min(1).max(100_000).default(2_000),
});

export type TMediaImageConfig = z.infer<typeof mediaImageSchema>;

/** Video generation through the OpenRouter Video API (`POST /videos`, then polling). */
export const mediaVideoSchema = z.object({
  model: z.string().min(1),
  resolution: z.string().default('720p'),
  defaultDuration: z.number().int().min(1).max(60).default(5),
  maxDuration: z.number().int().min(1).max(60).default(8),
  generateAudio: z.boolean().default(true),
  /** Per second of video, held before the call; the real cost is charged after. */
  estimateUsdPerSecond: z.number().min(0).max(100).default(0.3),
  pollIntervalMs: durationMs(10_000),
  timeoutMs: durationMs(900_000),
});

/** Speech generation through the OpenRouter speech API (`POST /audio/speech`). */
export const mediaSpeechSchema = z.object({
  model: z.string().min(1),
  voice: z.string().min(1),
  /** Other voices the model may choose when the user asks for one */
  voices: z.array(z.string().min(1)).max(50).optional(),
  /** `pcm` for models that only return raw audio (Gemini TTS); it is saved as WAV */
  format: z.enum(['mp3', 'pcm']).default('mp3'),
  /** Sample rate of 16-bit mono PCM, used to write the WAV header */
  pcmSampleRate: z.number().int().min(8_000).max(96_000).default(24_000),
  /** Delivery guidance for models that take it, e.g. the language and tone */
  instructions: z.string().max(1_000).optional(),
  maxChars: z.number().int().min(1).max(20_000).default(4_000),
  estimateUsd: z.number().min(0).max(100).default(0.05),
  timeoutMs: durationMs(120_000),
});

export const higgsfieldModelSchema = z.object({
  /** Model path on api.higgsfield.ai, e.g. `higgsfield-ai/soul/v2/standard` */
  id: z.string().regex(/^[a-z0-9][a-z0-9._/-]*$/i),
  kind: z.enum(['image', 'video']),
  label: z.string().min(1),
  description: z.string().optional(),
  /** Charged per generation; Higgsfield does not report the cost of one request. */
  priceUsd: z.number().min(0).max(100),
});

/** Higgsfield's own API, paid from the deployment's Higgsfield balance and charged to users. */
export const mediaHiggsfieldSchema = z.object({
  apiKeyId: z.string().min(1),
  apiKeySecret: z.string().min(1),
  baseURL: z.string().url().default('https://api.higgsfield.ai'),
  models: z.array(higgsfieldModelSchema).min(1).max(50),
  pollIntervalMs: durationMs(5_000),
  timeoutMs: durationMs(900_000),
});

export const mediaGenerationSchema = z.object({
  enabled: z.boolean().default(false),
  /** Only users who have bought (or been granted) a pack may generate; others are told why. */
  paidOnly: z.boolean().default(true),
  /** Custom endpoint whose server key, base URL and price multiplier the OpenRouter calls use */
  endpoint: z.string().default('OpenRouter'),
  image: mediaImageSchema.optional(),
  video: mediaVideoSchema.optional(),
  speech: mediaSpeechSchema.optional(),
  higgsfield: mediaHiggsfieldSchema.optional(),
  /**
   * Email of the account whose Higgsfield MCP connection is shared, as chosen in the admin panel
   * (stored as a deployment-wide override). Wins over `sharedOAuth.ownerEmail` on the server.
   */
  higgsfieldSharedOwnerEmail: z.string().email().optional(),
});

export type TMediaGenerationConfig = z.infer<typeof mediaGenerationSchema>;
export type THiggsfieldModel = z.infer<typeof higgsfieldModelSchema>;

/** `GET /api/media/status`: why each way to make images and videos is, or is not, usable. */
export type TMediaWayState =
  | 'active'
  | 'needs_pack'
  | 'disabled_by_admin'
  | 'not_configured'
  | 'needs_connection'
  | 'owner_not_connected'
  | 'not_allowed';

export type TMediaWayId =
  | 'image'
  | 'video'
  | 'speech'
  | 'higgsfield_api'
  | 'higgsfield_shared'
  | 'higgsfield_own';

/** An image model the user may pick. */
export interface TMediaImageModel {
  id: string;
  name?: string;
  /** Offered first when the user wants Persian text in the picture */
  persianText: boolean;
  /** Held before a picture, in USD; `/api/media/status` includes the deployment's markup. The
   *  real cost is charged after. */
  estimateUsd: number;
  /** Takes earlier images as references (edits) */
  editing?: boolean;
  /** The deployment's default (`mediaGeneration.image.model`) */
  default?: boolean;
}

export interface TMediaAvailability {
  paidOnly: boolean;
  hasPack: boolean;
  userSwitch: boolean | null;
  ways: Array<{ id: TMediaWayId; state: TMediaWayState; models?: string[] }>;
  higgsfieldServer?: string;
  /** Every image model the user may pick, the default first */
  imageModels?: TMediaImageModel[];
}

/** `GET /api/media/jobs/:id`: a background generation shown as a card in the chat. */
export interface TMediaJobView {
  id: string;
  kind: 'video' | 'clip';
  status: 'pending' | 'completed' | 'failed';
  label?: string;
  errorCode?: string;
  filepath?: string;
  type?: string;
  createdAt?: string;
  /** Clip jobs: 0..1 and the worker stage (queued, assets, tts, render, encode, ...) */
  progress?: number;
  stage?: string;
  /** Clip jobs: a cancel was asked for and is being applied */
  cancelRequested?: boolean;
  /** Clip jobs: who made the stock pictures used (photographer, source, licence) */
  credits?: TMediaCredit[];
}

/** One credit line for a stock picture in a clip. */
export interface TMediaCredit {
  /** e.g. `Photo by Jane Doe on Unsplash` */
  text: string;
  /** The picture's page (with the source's referral parameters where it asks for them) */
  url?: string;
  /** pexels, unsplash, pixabay or openverse */
  source: string;
  /** e.g. `Unsplash License`, `CC0 1.0` */
  licence: string;
}

/** The chat link of a background generation; the client renders it as a live card. */
export const MEDIA_JOB_LINK_PATTERN = /^\/api\/media\/jobs\/([a-f0-9]{24})$/i;
