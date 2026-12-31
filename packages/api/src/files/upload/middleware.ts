import {
  isAgentsEndpoint,
  getEndpointFileConfig,
  fileConfig as defaultFileConfig,
} from 'librechat-data-provider';
import type { EndpointFileConfig, FileConfig, RegexLike } from 'librechat-data-provider';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { CustomError } from '~/types';
import { createCustomError } from '~/middleware/error';

const MALFORMED_MULTIPART_PATTERNS = [
  /^Multipart:/i,
  /^Unexpected end of (?:form|multipart)/i,
  /^Malformed part header/i,
  /^Unsupported content type/i,
  /^Missing Content-Type/i,
];

function collectSupportedMimeTypes(
  customFileConfig: FileConfig | undefined,
  endpointFileConfig: EndpointFileConfig,
): RegexLike[] {
  const merged: RegexLike[] = endpointFileConfig.disabled
    ? []
    : [...(endpointFileConfig.supportedMimeTypes ?? [])];
  for (const config of Object.values(customFileConfig?.endpoints ?? {})) {
    if (config?.disabled) {
      continue;
    }
    for (const mimeType of config?.supportedMimeTypes ?? []) {
      merged.push(mimeType);
    }
  }
  return merged;
}

/**
 * Evaluates multer's synchronous file-filter rules for an upload request.
 * Returns a typed 4xx `CustomError` when refused, or `null` when accepted.
 */
export function checkUploadFileFilter({
  originalUrl,
  endpoint,
  endpointType,
  mimeType,
  reportedMimeType,
  customFileConfig,
}: {
  originalUrl: string;
  endpoint?: string;
  endpointType?: string;
  mimeType: string;
  reportedMimeType?: string;
  customFileConfig?: FileConfig;
}): CustomError | null {
  if (originalUrl.endsWith('/speech/stt') && mimeType.startsWith('audio/')) {
    return null;
  }

  const endpointFileConfig = getEndpointFileConfig({
    fileConfig: customFileConfig,
    endpoint,
    endpointType,
  });

  const isAvatarUpload =
    originalUrl.includes('/images/avatar') || originalUrl.includes('/images/agents/');
  const endpointKnown = typeof endpoint === 'string' && endpoint.trim().length > 0;
  if (
    !isAvatarUpload &&
    endpointKnown &&
    !isAgentsEndpoint(endpoint) &&
    endpointFileConfig?.disabled === true
  ) {
    return createCustomError(403, 'com_ui_attach_error_disabled');
  }

  /* An agent upload is validated again under the agent's own provider once the route
   * has resolved and authorized it. That provider's allowlist can be wider than the
   * `agents` entry, and this filter is synchronous so it cannot resolve it, so here the
   * question is only whether any configured endpoint accepts the type. The same applies
   * when `endpoint` arrives after `file` in the multipart stream. */
  const supportedMimeTypes =
    isAgentsEndpoint(endpoint) || (!endpointKnown && !isAvatarUpload)
      ? collectSupportedMimeTypes(customFileConfig, endpointFileConfig)
      : endpointFileConfig.supportedMimeTypes;

  if (
    !isAvatarUpload &&
    endpointFileConfig?.disabled === true &&
    (supportedMimeTypes?.length ?? 0) === 0
  ) {
    return createCustomError(403, 'com_ui_attach_error_disabled');
  }

  if (!defaultFileConfig.checkType(mimeType, supportedMimeTypes)) {
    return createCustomError(415, 'Unsupported file type: ' + (reportedMimeType || mimeType));
  }

  return null;
}

function isMalformedMultipartError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const record = error as Error & { errno?: unknown; status?: unknown; statusCode?: unknown };
  if (
    typeof record.errno === 'number' ||
    typeof record.statusCode === 'number' ||
    typeof record.status === 'number'
  ) {
    return false;
  }
  return MALFORMED_MULTIPART_PATTERNS.some((pattern) => pattern.test(error.message));
}

/**
 * Wraps multer upload middleware so size-limit and multipart refusals answer with
 * 4xx JSON instead of falling through to the global 500 error handler.
 */
export function wrapFileUploadMiddleware(parse: RequestHandler): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    parse(req, res, (error: unknown) => {
      if (!error) {
        return next();
      }
      if (typeof error === 'object' && error !== null) {
        const record = error as { name?: unknown; code?: unknown };
        if (record.name === 'MulterError') {
          if (record.code === 'LIMIT_FILE_SIZE') {
            res.status(413).json({ message: 'com_error_files_server_size_limit' });
            return;
          }
          if (record.code === 'LIMIT_FIELD_COUNT') {
            res.status(400).json({ message: 'Too many form fields' });
            return;
          }
          res.status(400).json({ message: 'com_error_files_upload' });
          return;
        }
      }
      if (isMalformedMultipartError(error)) {
        res.status(400).json({ message: 'com_error_files_upload' });
        return;
      }
      next(error);
    });
  };
}
