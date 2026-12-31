import { createHash } from 'node:crypto';
import {
  CODE_ENVIRONMENT_READ_IMAGE_MAX_BYTES,
  CODE_ENVIRONMENT_READ_IMAGE_DEFAULT_DIMENSION,
} from 'librechat-data-provider';
import type { CodeEnvironmentUserConfigSchema } from 'librechat-data-provider';
import { sniffImageMimeType } from '~/files/mime';

/** Read features a worker may negotiate; `image` answers with the bytes of a picture. */
export type WorkspaceReadFileFeature = 'image';

export const WORKSPACE_READ_FILE_FEATURES: readonly WorkspaceReadFileFeature[] = ['image'];

/** Room for everything in an answer but the picture: the path is the only long part. */
const ANSWER_OVERHEAD_BYTES = 64 * 1024;
const RESULT_KEYS: ReadonlySet<string> = new Set([
  'protocolVersion',
  'operation',
  'workspaceId',
  'path',
  'encoding',
  'content',
  'bytes',
  'sha256',
  'mimeType',
]);

export interface WorkspaceReadPictureResult {
  protocolVersion: 1;
  operation: 'read_file';
  workspaceId: string;
  path: string;
  encoding: 'base64';
  content: string;
  bytes: number;
  sha256: string;
  mimeType: string;
}

/** What the checks here look at in a `read_file` request. */
interface PictureRequest {
  path: string;
  encoding?: 'base64';
  maxBytes?: number;
  startLine?: number;
  maxLines?: number;
  instructionSha256?: string;
}

export interface PictureLimits {
  /** Largest picture that is fetched. */
  maxBytes: number;
  /** Longest side, in pixels, of the copy for the model and the chat. */
  maxDimension: number;
}

export function resolvePictureLimits(config?: CodeEnvironmentUserConfigSchema): PictureLimits {
  return {
    maxBytes: config?.limits?.maxReadImageBytes ?? CODE_ENVIRONMENT_READ_IMAGE_MAX_BYTES,
    maxDimension:
      config?.limits?.maxReadImageDimension ?? CODE_ENVIRONMENT_READ_IMAGE_DEFAULT_DIMENSION,
  };
}

/** The most bytes of an answer that carries a picture of up to `maxBytes`. */
export function pictureAnswerBytes(
  maxBytes: number = CODE_ENVIRONMENT_READ_IMAGE_MAX_BYTES,
): number {
  return Math.ceil(maxBytes / 3) * 4 + ANSWER_OVERHEAD_BYTES;
}

export function isValidPictureRequest(request: PictureRequest): boolean {
  const { maxBytes } = request;
  return (
    request.encoding === 'base64' &&
    request.startLine === undefined &&
    request.maxLines === undefined &&
    request.instructionSha256 === undefined &&
    (maxBytes === undefined ||
      (Number.isSafeInteger(maxBytes) &&
        maxBytes >= 1 &&
        maxBytes <= CODE_ENVIRONMENT_READ_IMAGE_MAX_BYTES))
  );
}

/** Whether the answer is exactly the picture it says it is: path, size, hash and type. */
export function isValidPictureResult(
  request: PictureRequest,
  value: Record<string, unknown>,
): boolean {
  const { content, bytes, sha256, mimeType } = value;
  if (
    Object.keys(value).some((key) => !RESULT_KEYS.has(key)) ||
    value.path !== request.path ||
    value.encoding !== 'base64' ||
    typeof content !== 'string' ||
    typeof mimeType !== 'string' ||
    typeof bytes !== 'number' ||
    bytes < 1 ||
    bytes > (request.maxBytes ?? CODE_ENVIRONMENT_READ_IMAGE_MAX_BYTES) ||
    content.length !== Math.ceil(bytes / 3) * 4
  ) {
    return false;
  }
  const picture = Buffer.from(content, 'base64');
  return (
    picture.length === bytes &&
    sniffImageMimeType(picture) === mimeType &&
    createHash('sha256').update(picture).digest('hex') === sha256
  );
}
