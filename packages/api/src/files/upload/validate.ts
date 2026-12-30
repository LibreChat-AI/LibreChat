import {
  isUUID,
  megabyte,
  mergeFileConfig,
  getEndpointFileConfig,
  fileConfig as defaultFileConfig,
} from 'librechat-data-provider';
import type { FileConfig } from 'librechat-data-provider';
import { UploadRefusalError } from './errors';

export interface ValidateUploadedFileInput {
  file: {
    size: number;
    mimetype: string;
  };
  body: {
    endpoint?: string;
    endpointType?: string;
    file_id?: string;
    width?: number | string;
    height?: number | string;
  };
  fileConfig?: FileConfig;
  image?: boolean;
  isAvatar?: boolean;
  endpointOverride?: string;
}

/**
 * Validates upload metadata, file size, MIME allowlist, and image dimensions against
 * the resolved endpoint file configuration, throwing a typed 4xx `UploadRefusalError`.
 */
export function validateUploadedFile({
  file,
  body,
  fileConfig,
  image,
  isAvatar,
  endpointOverride,
}: ValidateUploadedFileInput): void {
  const {
    endpoint: requestEndpoint,
    endpointType: requestEndpointType,
    file_id,
    width,
    height,
  } = body;
  const endpoint = endpointOverride ?? requestEndpoint;
  /* getEndpointFileConfig consults endpointType ahead of endpoint, so a composer upload
   * carrying `agents` would keep the Agents policy and shadow the provider the override
   * names. The override replaces both or neither. */
  const endpointType = endpointOverride != null ? undefined : requestEndpointType;

  if (!file_id && !isAvatar) {
    throw new UploadRefusalError('No file_id provided', 400);
  }

  if (file.size === 0) {
    throw new UploadRefusalError('com_error_files_empty', 400);
  }

  /* Validate UUID format before resolving config or storage, returning a 400 refusal. */
  if (!isAvatar && !isUUID.safeParse(file_id).success) {
    throw new UploadRefusalError('Invalid file_id provided', 400);
  }

  if (!endpoint && !isAvatar) {
    throw new UploadRefusalError('No endpoint provided', 400);
  }

  const resolvedConfig = fileConfig ?? mergeFileConfig(undefined);
  const endpointFileConfig = getEndpointFileConfig({
    endpoint,
    fileConfig: resolvedConfig,
    endpointType,
  });

  if (isAvatar !== true && endpointFileConfig?.disabled === true) {
    throw new UploadRefusalError(`File uploads are disabled for ${endpoint} endpoint`, 403, {
      redactedMessage: 'com_ui_attach_error_disabled',
    });
  }

  const fileSizeLimit =
    isAvatar === true ? resolvedConfig.avatarSizeLimit : endpointFileConfig.fileSizeLimit;

  if (fileSizeLimit != null && file.size > fileSizeLimit) {
    throw new UploadRefusalError(
      `File size limit of ${fileSizeLimit / megabyte} MB exceeded for ${
        isAvatar ? 'avatar upload' : `${endpoint} endpoint`
      }`,
      413,
      { redactedMessage: 'com_error_files_server_size_limit' },
    );
  }

  const checkType = resolvedConfig.checkType ?? defaultFileConfig.checkType;
  const isSupportedMimeType = checkType(file.mimetype, endpointFileConfig.supportedMimeTypes ?? []);

  if (!isSupportedMimeType) {
    throw new UploadRefusalError('com_error_files_unsupported', 415);
  }

  if (!image || isAvatar === true) {
    return;
  }

  if (!width) {
    throw new UploadRefusalError('No width provided', 400);
  }

  if (!height) {
    throw new UploadRefusalError('No height provided', 400);
  }
}
