import {
  Providers,
  FileContext,
  EModelEndpoint,
  EToolResources,
  mergeFileConfig,
  isRetiredEndpoint,
  isExplicitMimeConfig,
  isOpenAILikeProvider,
  isResponsesApiUpload,
  getEndpointFileConfig,
  isKnownProviderIdentifier,
  isSpeechProviderConfigured,
  isBedrockDocumentOrTextType,
  resolveUploadLLMDeliveryPath,
  resolveDefaultUploadLLMDeliveryPath,
} from 'librechat-data-provider';
import type { EndpointFileConfig, TDefaultLLMDeliveryPath } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { CheckAccessParams } from '~/middleware/access';
import type { CheckUploadCapability } from './code';
import type { ServerRequest } from '~/types';
import { UnsupportedProviderAudioError, UnsupportedProviderFileError } from './errors';
import { customFileRouting } from '~/endpoints/custom/providers';
import { resolveUploadCodeInterpreterEnabled } from './code';
import { getAudioFormat } from '~/files/encode/utils';

export { resolveAgentUploadRouting, resolveUploadCodeInterpreterEnabled } from './code';
export type {
  AgentUploadRoutingResult,
  ResolveAgentUploadRoutingParams,
  ResolveUploadCodeInterpreterParams,
} from './code';

/** Returns true after replying to a retired upload request. */
export function rejectRetiredUpload(
  res: Response,
  metadata: { endpoint?: unknown; assistant_id?: unknown } | null | undefined,
): boolean {
  const endpoint = metadata?.endpoint;
  if (
    (typeof endpoint === 'string' && isRetiredEndpoint(endpoint)) ||
    metadata?.assistant_id != null
  ) {
    res.status(410).json({ message: 'This upload endpoint has been retired' });
    return true;
  }
  return false;
}

/** The subset of an agent record this module reads. */
export interface UploadAgent {
  provider?: string;
  tools?: string[];
}

/** The subset of upload metadata that determines where a file is routed. */
export interface UploadMetadata {
  endpoint?: string;
  agent_id?: string;
  agentTools?: string[];
  tool_resource?: string | null;
  /** Azure carries native documents only through the Responses API. Multipart form data
   *  carries it as a string, so it arrives as "true" rather than a boolean. */
  useResponsesApi?: boolean | string;
  /** Ephemeral chat Code Interpreter toggle. Multipart form data carries it as "true". */
  execute_code?: boolean | string;
}

/** The uploaded file fields routing depends on. */
export interface UploadFile {
  mimetype: string;
  originalname?: string;
}

export type GetUploadAgent = (params: { id: string }) => Promise<UploadAgent | null>;

/** Request-scoped cache of the upload's agent, keyed by agent id. */
interface UploadAgentCarrier {
  _uploadAgentCache?: Map<string, Promise<UploadAgent | null>>;
}

/**
 * Reads the upload's agent once per request. Routing, authorization and processing each
 * need it, and this runs before any bytes are handled, so repeating the read adds a round
 * trip to every upload.
 */
export function resolveUploadAgent(
  req: ServerRequest,
  agentId: string | undefined,
  getAgent: GetUploadAgent,
): Promise<UploadAgent | null> {
  if (!agentId) {
    return Promise.resolve(null);
  }
  const carrier = req as ServerRequest & UploadAgentCarrier;
  if (!carrier._uploadAgentCache) {
    carrier._uploadAgentCache = new Map();
  }
  const cached = carrier._uploadAgentCache.get(agentId);
  if (cached) {
    return cached;
  }
  const pending = getAgent({ id: agentId });
  carrier._uploadAgentCache.set(agentId, pending);
  return pending;
}

/**
 * Agent uploads carry endpoint `agents`; the agent's own provider governs both the file
 * configuration used for validation and the delivery-path routing.
 */
export async function resolveUploadEndpoint({
  req,
  metadata,
  getAgent,
}: {
  req: ServerRequest;
  metadata: UploadMetadata;
  getAgent: GetUploadAgent;
}): Promise<string | undefined> {
  if (!metadata.agent_id) {
    return metadata.endpoint;
  }
  const agent = await resolveUploadAgent(req, metadata.agent_id, getAgent);
  return agent?.provider || metadata.endpoint;
}

/**
 * The destination this upload will actually be processed under. A unified upload names no
 * tool resource but is promoted to a text context when routing sends it there, and both
 * the content preflight and the image route have to agree with the processing path about
 * where the file is going.
 */
export async function resolveEffectiveToolResource({
  req,
  metadata,
  getAgent,
  checkCapability,
  getRoleByName,
  checkCodeCapability,
  getRunCodeGrant,
}: {
  req: ServerRequest;
  metadata: UploadMetadata;
  getAgent: GetUploadAgent;
  checkCapability?: CheckUploadCapability;
  getRoleByName?: CheckAccessParams['getRoleByName'];
  checkCodeCapability?: () => Promise<boolean>;
  getRunCodeGrant?: () => Promise<boolean | undefined>;
}): Promise<string | undefined> {
  if (metadata.tool_resource === EToolResources.ocr) {
    return EToolResources.context;
  }
  if (metadata.tool_resource) {
    return metadata.tool_resource;
  }

  const fileConfig = mergeFileConfig(req.config?.fileConfig);
  const endpoint = await resolveUploadEndpoint({ req, metadata, getAgent });
  const endpointConfig = getEndpointFileConfig({ fileConfig, endpoint });
  const custom = customFileRouting(req.config?.endpoints?.custom, endpoint);
  const file = req.file as UploadFile;
  const codeInterpreterEnabled = await resolveUploadCodeInterpreterEnabled({
    req,
    metadata,
    mimeType: file.mimetype,
    legacyUploadUX: endpointConfig?.legacyFileUploadUX === true,
    resolveAgent: () => resolveUploadAgent(req, metadata.agent_id, getAgent),
    checkCapability,
    getRoleByName,
    checkCodeCapability,
    getRunCodeGrant,
  });
  const path = resolveUploadLLMDeliveryPath({
    toolResource: metadata.tool_resource,
    mimeType: file.mimetype,
    endpointConfig,
    fileConfig,
    endpoint,
    ...custom,
    useResponsesApi: isResponsesApiUpload(metadata.useResponsesApi),
    sttConfigured: isSpeechProviderConfigured(req.config?.speech?.stt),
    codeInterpreterEnabled,
  });
  const provider =
    custom.endpointProvider ??
    (isKnownProviderIdentifier(endpoint) ? endpoint : EModelEndpoint.openAI);
  const usesInputAudio =
    provider?.toLowerCase() === Providers.OPENROUTER ||
    (isOpenAILikeProvider(provider) &&
      isExplicitMimeConfig(endpointConfig.supportedMimeTypes) &&
      fileConfig.checkType?.(file.mimetype, endpointConfig.supportedMimeTypes));
  if (
    path === 'provider' &&
    endpoint != null &&
    endpoint !== EModelEndpoint.agents &&
    file.mimetype.startsWith('audio/') &&
    usesInputAudio &&
    !getAudioFormat(file.mimetype, file.originalname ?? '')
  ) {
    throw new UnsupportedProviderAudioError();
  }
  /* The person chose the model as the only reader, and Bedrock is sent images, documents and text
   * only. Without a choice a tool may still read the file, so that upload is not refused here. */
  if (
    endpointConfig?.legacyFileUploadUX === true &&
    provider?.toLowerCase() === Providers.BEDROCK &&
    !file.mimetype.startsWith('image/') &&
    !isBedrockDocumentOrTextType(file.mimetype)
  ) {
    throw new UnsupportedProviderFileError();
  }
  return path === 'text' ? EToolResources.context : undefined;
}

const GENERATED_FILE_CONTEXTS = new Set<string>([
  FileContext.execute_code,
  FileContext.execute_code_snapshot,
  FileContext.run_artifact,
  FileContext.image_generation,
  FileContext.viewed_image,
  FileContext.assistants_output,
]);

/** Whether a file record was produced by code execution or another tool rather than uploaded. */
export function isGeneratedFileContext(context: string | null | undefined): boolean {
  return context != null && GENERATED_FILE_CONTEXTS.has(context);
}

/**
 * Resolves the initial inferred delivery path for a generated file (code output or tool artifact)
 * through the same delivery-path resolution uploads use.
 */
export function resolveGeneratedFileDeliveryPath({
  mimeType,
  config,
  endpoint = EModelEndpoint.agents,
  endpointConfig,
  codeInterpreterEnabled,
}: {
  mimeType: string;
  config?: Pick<AppConfig, 'fileConfig' | 'speech' | 'endpoints'>;
  endpoint?: string;
  endpointConfig?: EndpointFileConfig;
  codeInterpreterEnabled?: boolean;
}): TDefaultLLMDeliveryPath {
  const fileConfig = mergeFileConfig(config?.fileConfig);
  const resolvedEndpoint = endpoint || EModelEndpoint.agents;
  const resolvedEndpointConfig =
    endpointConfig ?? getEndpointFileConfig({ fileConfig, endpoint: resolvedEndpoint });
  return resolveDefaultUploadLLMDeliveryPath({
    mimeType,
    endpointConfig: resolvedEndpointConfig,
    fileConfig,
    endpoint: resolvedEndpoint,
    ...customFileRouting(config?.endpoints?.custom, resolvedEndpoint),
    sttConfigured: isSpeechProviderConfigured(config?.speech?.stt),
    codeInterpreterEnabled,
  });
}

/**
 * Returns `{ llmDeliveryPath }` when `context` is a generated file context, or `{}` for
 * non-generated contexts such as avatars.
 */
export function getGeneratedFileDeliveryFields(params: {
  mimeType: string;
  context?: string | null;
  config?: Pick<AppConfig, 'fileConfig' | 'speech' | 'endpoints'>;
  endpoint?: string;
  endpointConfig?: EndpointFileConfig;
  codeInterpreterEnabled?: boolean;
}): { llmDeliveryPath?: TDefaultLLMDeliveryPath } {
  if (!isGeneratedFileContext(params.context)) {
    return {};
  }
  /* The model saw it when the agent read it, and the original stays where it was. */
  if (params.context === FileContext.viewed_image) {
    return { llmDeliveryPath: 'none' };
  }
  return { llmDeliveryPath: resolveGeneratedFileDeliveryPath(params) };
}
