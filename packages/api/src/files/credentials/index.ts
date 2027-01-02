import path from 'node:path';
import { logger } from '@librechat/data-schemas';
import { Constants } from 'librechat-data-provider';
import type {
  TFileConfig,
  TImageCredentialsConfig,
  TImageGenerationConfig,
} from 'librechat-data-provider';
import type { ImageSource, SignJob } from './signing-worker';
import type { ImageSigner, UnsignedCode } from './signer';
import type { WatermarkLabel } from '../watermark';
import type { TrySigning } from './identity';
import {
  BUILTIN_IMAGE_GENERATION_TOOLS,
  isMcpImageToolName,
  shouldWatermarkImageTool,
} from '../watermark';
import { GEMINI_IMAGE_GEN_TOOL, IMAGE_EDIT_OAI_TOOL } from '~/tools/toolkits/mapping';
import { registerShutdownTask } from '~/app/shutdown';
import { createIdentityStore } from './identity';
import { createImageSigner } from './signer';

/** The IPTC term for a picture a model changed, as the signing worker states it. */
const EDITED_SOURCE =
  'http://cv.iptc.org/newscodes/digitalsourcetype/compositeWithTrainedAlgorithmicMedia';
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_SIZE_MB = 50;
/** One pixel, enough to learn whether the C2PA module accepts a certificate. */
const TRIAL_IMAGE = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const SIGNABLE_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

export type CredentialsSetting =
  | string
  | (Pick<TImageGenerationConfig, 'keepOriginal' | 'watermark'> & {
      contentCredentials?: TImageCredentialsConfig;
    });

const getWorkerPath = (): string =>
  path.join(
    path.dirname(require.resolve('@librechat/api')),
    'files/credentials/signing-worker.cjs',
  );

/** Signs a tiny image, because only the C2PA module knows which certificates it accepts. */
const trySigning: TrySigning = async (identity) => {
  const trial = createImageSigner(getWorkerPath(), async () => identity);
  const result = await trial.sign(
    {
      image: TRIAL_IMAGE,
      type: 'image/png',
      source: 'generated',
      actions: [],
      version: String(Constants.VERSION),
    },
    trialTimeoutMs,
  );
  await trial.close();
  return result.ok ? true : result.code;
};

const identities = createIdentityStore(
  () => ({
    key: process.env.IMAGE_SIGNING_KEY_PATH?.trim(),
    chain: process.env.IMAGE_SIGNING_CERT_PATH?.trim(),
  }),
  trySigning,
);
let signer: ImageSigner | undefined;
let timestampUrl: string | undefined;
let trialTimeoutMs = DEFAULT_TIMEOUT_MS;

/**
 * Applies `librechat.yaml` at startup. The time stamp address is taken here and nowhere else, so
 * no tenant, role or user setting can point the server at another host. A bad key or certificate
 * is reported now rather than with the first image, and never stops the server.
 */
export async function configureImageCredentials(config?: TImageCredentialsConfig): Promise<void> {
  timestampUrl = config?.timestampUrl;
  trialTimeoutMs = config?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (config?.enabled === true) {
    await identities.load();
  }
}

function getSettings(
  setting?: CredentialsSetting,
  toolName?: string,
): TImageCredentialsConfig | undefined {
  if (
    !setting ||
    typeof setting !== 'object' ||
    (setting.keepOriginal && !shouldWatermarkImageTool(toolName, setting.watermark))
  ) {
    return undefined;
  }
  return setting.contentCredentials?.enabled === true ? setting.contentCredentials : undefined;
}

/**
 * Whether images saved for `toolName` get signed Content Credentials. Built-in image tools do
 * whenever the feature is on, MCP tools only with `includeMcp`, and nothing does when the
 * original bytes are preserved.
 */
export function shouldSignImageTool(toolName?: string, setting?: CredentialsSetting): boolean {
  const settings = getSettings(setting, toolName);
  if (!settings || !toolName) {
    return false;
  }
  return (
    BUILTIN_IMAGE_GENERATION_TOOLS.has(toolName) ||
    (settings.includeMcp === true && isMcpImageToolName(toolName))
  );
}

export function warnUnsigned(code: UnsignedCode | 'original_unavailable'): void {
  logger.warn(`[imageCredentials] Image saved without Content Credentials: ${code}`);
}

/** What a tool got from its image service, before the tool changed it. */
export interface ProviderImage {
  buffer: Buffer;
  /** The service was given images to work from. */
  edited: boolean;
}

/** A symbol, so the bytes never appear when an artifact is serialized. */
const PROVIDER_IMAGE: unique symbol = Symbol('providerImage');

type ImageArtifact = object & { [PROVIDER_IMAGE]?: ProviderImage };

/**
 * Keeps the service's own bytes with an artifact when its images will be signed. `contents` is
 * what was sent to the service: any image among it makes the result an edit, not a creation.
 */
export function attachProviderImage<T extends object>(
  artifact: T,
  { buffer, contents }: { buffer: Buffer; contents: readonly { inlineData?: object }[] },
  context: { toolName: string; setting?: CredentialsSetting },
): T {
  if (!shouldSignImageTool(context.toolName, context.setting)) {
    return artifact;
  }
  const image: ProviderImage = { buffer, edited: contents.some((part) => part.inlineData != null) };
  return Object.assign(artifact, { [PROVIDER_IMAGE]: image });
}

export function getProviderImage(artifact?: ImageArtifact | null): ProviderImage | undefined {
  return artifact?.[PROVIDER_IMAGE];
}

function resolveSource(toolName: string, provider?: ProviderImage): ImageSource {
  if (!BUILTIN_IMAGE_GENERATION_TOOLS.has(toolName)) {
    return 'returned';
  }
  if (toolName === IMAGE_EDIT_OAI_TOOL) {
    return 'edited';
  }
  if (toolName !== GEMINI_IMAGE_GEN_TOOL) {
    return 'generated';
  }
  /* The same Gemini tool creates and edits, and only its own note tells which. */
  if (!provider) {
    return 'returned';
  }
  return provider.edited ? 'edited' : 'generated';
}

interface ImageShape {
  buffer: Buffer;
  type?: string;
  width?: number;
  height?: number;
}

function describeActions(
  image: ImageShape,
  original: ImageShape,
  label?: WatermarkLabel,
): SignJob['actions'] {
  const actions: SignJob['actions'] = [];
  if (original.width && original.height && image.width && image.height) {
    if (original.width !== image.width || original.height !== image.height) {
      actions.push({ action: 'c2pa.resized.proportional' });
    }
  }
  if (label) {
    const action = label === 'text' ? 'c2pa.addedText' : 'c2pa.edited';
    actions.push({ action, description: 'Visible label added' });
  }
  if (original.type && original.type !== image.type) {
    actions.push({ action: 'c2pa.transcoded' });
  }
  return actions;
}

/**
 * Signs `image`, the finished bytes about to be stored. Returns the signed bytes, or `null` after
 * one warning when the image has to be saved as it is.
 */
export async function signImage(params: {
  image: ImageShape;
  /** The bytes the tool returned, described from the bytes themselves. */
  original: ImageShape;
  provider?: ProviderImage;
  /** The picture an area edit was made from. */
  parent?: ImageShape;
  /** What the visible label shows; absent when the image has none. */
  label?: WatermarkLabel;
  /** Nothing has changed the service's bytes, not even a re-encoding that no action records. */
  unchanged?: boolean;
  toolName: string;
  setting?: CredentialsSetting;
}): Promise<Buffer | null> {
  const { image, original, parent, toolName } = params;
  const settings = getSettings(params.setting, toolName);
  if (!image.type || !SIGNABLE_TYPES.has(image.type)) {
    warnUnsigned('unsupported_format');
    return null;
  }
  if (!signer) {
    signer = createImageSigner(getWorkerPath(), identities.load);
    registerShutdownTask('image credentials signer', () => signer?.close());
  }
  const maxBytes = (settings?.maxSizeMB ?? DEFAULT_MAX_SIZE_MB) * 1024 * 1024;
  const result = await signer.sign(
    {
      image: image.buffer,
      type: image.type,
      original: original.buffer.length <= maxBytes ? original.buffer : undefined,
      originalType: original.type,
      parent: parent && {
        data: parent.buffer.length <= maxBytes ? parent.buffer : undefined,
        type: parent.type,
      },
      source: resolveSource(toolName, params.provider),
      unchanged: params.unchanged,
      actions: [
        /* The parent is the person's picture, so only this says that a model changed it. */
        ...(parent ? [{ action: 'c2pa.edited', digitalSourceType: EDITED_SOURCE }] : []),
        ...describeActions(image, original, params.label),
      ],
      version: String(Constants.VERSION),
      timestampUrl,
    },
    settings?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  if (!result.ok) {
    /* A missing or unusable certificate was already reported once, by itself. */
    if (result.code !== 'no_identity') {
      warnUnsigned(result.code);
    }
    return null;
  }
  if (result.stamp === false) {
    logger.warn('[imageCredentials] Image signed without a time stamp: timestamp_failed');
  }
  return result.image;
}

/** `fileConfig` as clients may see it: how images are signed is the server's business. */
export function getClientFileConfig(
  fileConfig?: TFileConfig | null,
): TFileConfig | null | undefined {
  if (!fileConfig) {
    return fileConfig;
  }
  const { extractionService: _service, ...visible } = fileConfig;
  if (!visible.imageGeneration?.contentCredentials) {
    return visible;
  }
  const { contentCredentials: _hidden, ...imageGeneration } = visible.imageGeneration;
  return { ...visible, imageGeneration };
}
