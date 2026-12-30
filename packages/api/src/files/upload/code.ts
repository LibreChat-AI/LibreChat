import {
  EToolResources,
  AgentCapabilities,
  isEphemeralAgentId,
  isResponsesApiUpload,
  isSpreadsheetMimeType,
  isCodeInterpreterUpload,
  resolveUploadDestination,
  isSpeechProviderConfigured,
  resolveUploadLLMDeliveryPath,
} from 'librechat-data-provider';
import type {
  TEndpoint,
  FileConfig,
  EndpointFileConfig,
  TDefaultLLMDeliveryPath,
} from 'librechat-data-provider';
import type { ToolRoleGrants } from '../../tools/rolePermissions';
import type { CheckAccessParams } from '../../middleware/access';
import type { ServerRequest } from '~/types';
import { customFileRouting } from '../../endpoints/custom/providers';
import { resolveToolRoleGrants } from '../../tools/rolePermissions';

/** The subset of an agent record upload routing reads. */
export interface UploadCodeAgent {
  tools?: string[];
}

/** Upload metadata fields that decide whether Code Interpreter applies. */
export interface UploadCodeMetadata {
  agent_id?: string;
  agentTools?: string[];
  tool_resource?: string | null;
  useResponsesApi?: boolean | string;
  /** Ephemeral chat Code Interpreter toggle. Multipart form data carries it as "true". */
  execute_code?: boolean | string;
}

export type CheckUploadCapability = (
  req: ServerRequest,
  capability: AgentCapabilities,
) => Promise<boolean>;

export interface ResolveUploadCodeInterpreterParams {
  req: ServerRequest;
  metadata: UploadCodeMetadata;
  mimeType: string;
  legacyUploadUX?: boolean;
  /** Loads the upload's saved agent when tools were not pre-resolved. */
  resolveAgent?: () => Promise<UploadCodeAgent | null>;
  /** Already-narrowed agent tools when the caller resolved them. */
  agentTools?: string[];
  checkCapability?: CheckUploadCapability;
  getRoleByName?: CheckAccessParams['getRoleByName'];
  checkCodeCapability?: () => Promise<boolean>;
  getRunCodeGrant?: () => Promise<boolean | undefined>;
}

/** Capability gate for each tool that can consume a file kept off the model path. */
const CONSUMER_CAPABILITIES: ReadonlyArray<readonly [EToolResources, AgentCapabilities]> = [
  [EToolResources.execute_code, AgentCapabilities.execute_code],
  [EToolResources.file_search, AgentCapabilities.file_search],
];

/**
 * Narrows an agent's tools to those this deployment will actually honor. Filing a file
 * under a disabled capability fails the upload on a rule the agent's tool order picked.
 */
async function filterEnabledConsumers(
  req: ServerRequest,
  agentTools: string[] | undefined,
  roleGrants: Partial<ToolRoleGrants> | undefined,
  checkCapability: CheckUploadCapability,
): Promise<string[] | undefined> {
  if (!agentTools?.length) {
    return agentTools;
  }
  const candidates = CONSUMER_CAPABILITIES.filter(([resource]) => agentTools.includes(resource));
  if (candidates.length === 0) {
    return agentTools;
  }
  const enabled = await Promise.all(
    candidates.map(([, capability]) => checkCapability(req, capability)),
  );
  const disabled = new Set<string>(
    candidates
      .filter(([resource], index) => {
        if (!enabled[index]) {
          return true;
        }
        if (resource === EToolResources.execute_code) {
          return roleGrants?.runCode === false;
        }
        return resource === EToolResources.file_search && roleGrants?.fileSearch === false;
      })
      .map(([resource]) => resource),
  );
  return disabled.size > 0 ? agentTools.filter((tool) => !disabled.has(tool)) : agentTools;
}

/**
 * Whether Code Interpreter is enabled and authorized for this upload.
 *
 * Only spreadsheet uploads without an explicit `tool_resource` consult this, so other
 * uploads pay no capability or role lookup. Saved agents are judged strictly by their
 * own tool list (ignoring any client `execute_code` flag); ephemeral chats read the
 * client toggle and still verify deployment capability and role grant server-side.
 */
export async function resolveUploadCodeInterpreterEnabled({
  req,
  metadata,
  mimeType,
  legacyUploadUX = false,
  resolveAgent,
  agentTools,
  checkCapability,
  getRoleByName,
  checkCodeCapability,
  getRunCodeGrant,
}: ResolveUploadCodeInterpreterParams): Promise<boolean> {
  const checkCode =
    checkCodeCapability ??
    (checkCapability ? () => checkCapability(req, AgentCapabilities.execute_code) : undefined);
  const checkGrant =
    getRunCodeGrant ??
    (getRoleByName
      ? async () =>
          (await resolveToolRoleGrants({ req, getRoleByName, context: 'fileUpload' })).runCode
      : undefined);

  if (
    legacyUploadUX ||
    metadata.tool_resource != null ||
    !isSpreadsheetMimeType(mimeType) ||
    checkCode == null ||
    checkGrant == null
  ) {
    return false;
  }

  let requested = false;
  const resolvedTools = agentTools ?? metadata.agentTools;
  if (resolvedTools != null) {
    requested = resolvedTools.includes(EToolResources.execute_code);
  } else if (metadata.agent_id && !isEphemeralAgentId(metadata.agent_id)) {
    const agent = resolveAgent ? await resolveAgent() : null;
    requested = agent?.tools?.includes(EToolResources.execute_code) === true;
  } else {
    const body = req.body as UploadCodeMetadata | undefined;
    requested = isCodeInterpreterUpload(metadata.execute_code ?? body?.execute_code);
  }

  if (!requested) {
    return false;
  }

  const [enabled, grant] = await Promise.all([checkCode(), checkGrant()]);
  return enabled && grant === true;
}

export interface ResolveAgentUploadRoutingParams {
  req: ServerRequest;
  metadata: UploadCodeMetadata;
  mimeType: string;
  endpoint?: string;
  endpointConfig?: EndpointFileConfig;
  fileConfig?: FileConfig;
  customEndpoints?: Array<Partial<Pick<TEndpoint, 'name' | 'provider' | 'baseURL'>>>;
  sttConfig?: Parameters<typeof isSpeechProviderConfigured>[0];
  isMessageAttachment: boolean;
  hasAgent: boolean;
  checkCapability: CheckUploadCapability;
  resolveRoleGrants: () => Promise<Partial<ToolRoleGrants> | undefined>;
}

export interface AgentUploadRoutingResult {
  llmDeliveryPath: TDefaultLLMDeliveryPath;
  destination: ReturnType<typeof resolveUploadDestination>;
  toolRoleGrants: Partial<ToolRoleGrants> | undefined;
}

/**
 * Resolves delivery path, authorized consumer grants, and destination for an agent upload
 * in one place so CJS upload handlers stay thin wiring.
 */
export async function resolveAgentUploadRouting({
  req,
  metadata,
  mimeType,
  endpoint,
  endpointConfig,
  fileConfig,
  customEndpoints,
  sttConfig,
  isMessageAttachment,
  hasAgent,
  checkCapability,
  resolveRoleGrants,
}: ResolveAgentUploadRoutingParams): Promise<AgentUploadRoutingResult> {
  const toolResource = metadata.tool_resource;
  const legacyUploadUX = endpointConfig?.legacyFileUploadUX === true;
  /* Only a permanent agent upload can land on a context resource, so the capability is
   * looked up only there and the common attachment path pays nothing for it. */
  const contextEnabled =
    isMessageAttachment || !hasAgent
      ? undefined
      : await checkCapability(req, AgentCapabilities.context);

  let toolRoleGrantsPromise: Promise<Partial<ToolRoleGrants> | undefined> | undefined;
  const loadToolRoleGrants = () => (toolRoleGrantsPromise ??= resolveRoleGrants());

  const hasRoleGatedConsumer =
    toolResource === EToolResources.execute_code ||
    toolResource === EToolResources.file_search ||
    metadata.agentTools?.some(
      (tool) => tool === EToolResources.execute_code || tool === EToolResources.file_search,
    );
  const toolRoleGrants = hasRoleGatedConsumer ? await loadToolRoleGrants() : undefined;
  const enabledAgentTools = await filterEnabledConsumers(
    req,
    metadata.agentTools,
    toolRoleGrants,
    checkCapability,
  );
  const codeInterpreterEnabled = await resolveUploadCodeInterpreterEnabled({
    req,
    metadata,
    mimeType,
    legacyUploadUX,
    agentTools: enabledAgentTools,
    checkCapability,
    getRunCodeGrant: async () => (await loadToolRoleGrants())?.runCode,
  });

  const body = req.body as UploadCodeMetadata | undefined;
  const llmDeliveryPath = resolveUploadLLMDeliveryPath({
    toolResource,
    mimeType,
    endpointConfig,
    fileConfig,
    endpoint,
    ...customFileRouting(customEndpoints, endpoint),
    useResponsesApi: isResponsesApiUpload(metadata.useResponsesApi ?? body?.useResponsesApi),
    sttConfigured: isSpeechProviderConfigured(sttConfig),
    codeInterpreterEnabled,
  });

  const destination = resolveUploadDestination({
    toolResource,
    deliveryPath: llmDeliveryPath,
    mimeType,
    agentTools: enabledAgentTools,
    hasAgent,
    isMessageAttachment,
    /* A message attachment can acquire a file-tool consumer later in the same draft or
     * on a later turn. This deliberately includes saved agents whose persisted tools are
     * empty: skills and per-turn tool selection are not represented by agent.tools.
     * Audio has no deferred file-tool contract and still requires STT. Permanent agent
     * uploads must be filed under a durable resource before returning. */
    allowUnknownMessageConsumer: isMessageAttachment && !mimeType.startsWith('audio/'),
    contextEnabled,
  });

  return { llmDeliveryPath, destination, toolRoleGrants };
}
