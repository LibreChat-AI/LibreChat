import {
  isUUID,
  megabyte,
  EToolResources,
  mergeFileConfig,
  getEndpointFileConfig,
  canToolResourceConsume,
  fileConfig as defaultFileConfig,
} from 'librechat-data-provider';
import type { FileConfig } from 'librechat-data-provider';
import { UploadRefusalError } from './errors';

/** Reader-facing names for the destinations an upload can be rejected against. */
const TOOL_RESOURCE_LABELS: Record<string, string> = {
  [EToolResources.execute_code]: 'the code interpreter',
  [EToolResources.file_search]: 'file search',
  [EToolResources.context]: 'text context',
  [EToolResources.image_edit]: 'image editing',
  [EToolResources.ocr]: 'OCR',
};

export type UploadCapabilityRefusal = 'execute_code' | 'file_search' | 'ocr';

const CAPABILITY_REFUSALS: Record<
  UploadCapabilityRefusal,
  { message: string; userMessage: string }
> = {
  execute_code: {
    message: 'Code execution is not enabled for Agents',
    userMessage: 'com_error_files_code_disabled',
  },
  file_search: {
    message: 'File search is not enabled for Agents',
    userMessage: 'com_error_files_file_search_disabled',
  },
  ocr: {
    message: 'OCR capability is not enabled for Agents',
    userMessage: 'com_error_files_ocr_disabled',
  },
};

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

export interface LegacyAgentToolResourceInput {
  agentId?: string;
  toolResource?: string;
  messageAttachment: boolean;
  legacyUploadUX: boolean;
}

export interface AgentUploadDestinationInput {
  destination: {
    rejection?: string;
    toolResource?: EToolResources;
  };
  mimeType: string;
  messageAttachment: boolean;
  agentId?: string;
}

export interface ImageUploadAllowedInput {
  deliveryPath: string;
  effectiveToolResource?: string | null;
  endpoint?: string;
  mimeType: string;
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
    throw new UploadRefusalError('No file_id provided', 400, {
      userMessage: 'com_error_files_upload',
    });
  }

  if (file.size === 0) {
    throw new UploadRefusalError('com_error_files_empty', 400);
  }

  /* Validate UUID format before resolving config or storage, returning a 400 refusal. */
  if (!isAvatar && !isUUID.safeParse(file_id).success) {
    throw new UploadRefusalError('Invalid file_id provided', 400, {
      userMessage: 'com_error_files_upload',
    });
  }

  if (!endpoint && !isAvatar) {
    throw new UploadRefusalError('No endpoint provided', 400, {
      userMessage: 'com_error_files_upload',
    });
  }

  const resolvedConfig = fileConfig ?? mergeFileConfig(undefined);
  const endpointFileConfig = getEndpointFileConfig({
    endpoint,
    fileConfig: resolvedConfig,
    endpointType,
  });

  if (isAvatar !== true && endpointFileConfig?.disabled === true) {
    throw new UploadRefusalError(`File uploads are disabled for ${endpoint} endpoint`, 403, {
      userMessage: 'com_ui_attach_error_disabled',
    });
  }

  const rawLimit =
    isAvatar === true ? resolvedConfig.avatarSizeLimit : endpointFileConfig.fileSizeLimit;
  const fileSizeLimit =
    isAvatar === true || (rawLimit != null && rawLimit > 0) ? rawLimit : undefined;

  if (fileSizeLimit != null && file.size > fileSizeLimit) {
    const limitMB = Number((fileSizeLimit / megabyte).toFixed(2));
    const target = isAvatar ? 'avatar upload' : `${endpoint} endpoint`;
    throw new UploadRefusalError(`File size limit of ${limitMB} MB exceeded for ${target}.`, 413, {
      userMessage: isAvatar
        ? 'com_error_files_avatar_size_limit'
        : 'com_error_files_endpoint_size_limit',
      userMessageParams: { 0: limitMB },
    });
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
    throw new UploadRefusalError('No width provided', 400, {
      userMessage: 'com_error_files_validation',
    });
  }

  if (!height) {
    throw new UploadRefusalError('No height provided', 400, {
      userMessage: 'com_error_files_validation',
    });
  }
}

/** Rejects legacy agent uploads that omit an explicit tool resource. */
export function assertLegacyAgentToolResource({
  agentId,
  toolResource,
  messageAttachment,
  legacyUploadUX,
}: LegacyAgentToolResourceInput): void {
  if (agentId && !toolResource && !messageAttachment && legacyUploadUX) {
    throw new UploadRefusalError('No tool resource provided for agent file upload', 400, {
      userMessage: 'com_error_files_upload',
    });
  }
}

/**
 * Validates the routed destination for an agent upload and returns the resolved
 * tool resource, throwing a typed 4xx `UploadRefusalError` when rejected.
 */
export function assertAgentUploadDestination({
  destination,
  mimeType,
  messageAttachment,
  agentId,
}: AgentUploadDestinationInput): EToolResources | undefined {
  if (destination.rejection === 'no-consumer') {
    throw new UploadRefusalError(
      `Files of type ${mimeType} are not sent to the model here, and this conversation has no agent whose tools could read them. Attach it to an agent with the code interpreter or file search enabled, or upload a supported file type.`,
      415,
      { userMessage: 'com_error_files_no_consumer' },
    );
  }
  if (destination.rejection === 'context-disabled') {
    throw new UploadRefusalError(
      `Files of type ${mimeType} are saved to an agent as extracted text, and the context capability is disabled. Enable it for Agents, or attach the file to a message instead.`,
      403,
      { userMessage: 'com_error_files_context_disabled' },
    );
  }
  if (destination.rejection === 'no-agent-resource') {
    throw new UploadRefusalError(
      `Files of type ${mimeType} cannot be saved to an agent on their own. Attach the file to a message, or enable the code interpreter or file search so the agent has somewhere to keep it.`,
      415,
      { userMessage: 'com_error_files_no_agent_resource' },
    );
  }

  const effectiveToolResource = destination.toolResource;
  if (effectiveToolResource && !canToolResourceConsume(effectiveToolResource, mimeType)) {
    throw new UploadRefusalError(
      `Files of type ${mimeType} cannot be read by ${TOOL_RESOURCE_LABELS[effectiveToolResource] ?? effectiveToolResource}.`,
      415,
      { userMessage: 'com_error_files_unsupported' },
    );
  }

  if (!messageAttachment && !agentId) {
    throw new UploadRefusalError('No agent ID provided for agent file upload', 400, {
      userMessage: 'com_error_files_upload',
    });
  }

  return effectiveToolResource;
}

/** Rejects an agent upload when its required server capability is disabled. */
export function assertAgentUploadCapability(
  enabled: boolean,
  capability: UploadCapabilityRefusal,
): void {
  if (!enabled) {
    const refusal = CAPABILITY_REFUSALS[capability];
    throw new UploadRefusalError(refusal.message, 403, {
      userMessage: refusal.userMessage,
    });
  }
}

/** Rejects a context upload whose MIME type is not enabled for text parsing. */
export function assertTextUploadSupported(supported: boolean, mimeType: string): void {
  if (!supported) {
    throw new UploadRefusalError(`File type ${mimeType} is not supported for text parsing.`, 415, {
      userMessage: 'com_error_files_unsupported',
    });
  }
}

/** Rejects an image upload when neither the model nor any tool resource can consume it. */
export function assertImageUploadAllowed({
  deliveryPath,
  effectiveToolResource,
  endpoint,
  mimeType,
}: ImageUploadAllowedInput): void {
  if (deliveryPath === 'none' && effectiveToolResource == null && endpoint !== 'agents') {
    throw new UploadRefusalError(
      `Files of type ${mimeType} are not sent to the model here, and this conversation has no agent whose tools could read them.`,
      415,
      { userMessage: 'com_error_files_no_consumer' },
    );
  }
}
