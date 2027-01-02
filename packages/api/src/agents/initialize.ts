import { isFileDeleting, logger } from '@librechat/data-schemas';
import { BashExecutionToolDefinition, Providers } from '@librechat/agents';
import {
  callerMay,
  Tools,
  resolveSubagents,
  Constants,
  ErrorTypes,
  EModelEndpoint,
  FileContext,
  EToolResources,
  canToolResourceConsume,
  paramEndpoints,
  isAgentsEndpoint,
  AgentCapabilities,
  isSpreadsheetMimeType,
  hasModelReadableText,
  hasInferredLLMDeliveryPath,
  resolveAllowedStatefulCodeEnvironments,
  hasActivePiiFields,
  hasActivePiiPatterns,
  replaceSpecialVars,
  providerEndpointMap,
  normalizeEndpointName,
  isActionTool,
} from 'librechat-data-provider';
import type {
  AgentToolResources,
  AgentToolOptions,
  TEndpointOption,
  ReasoningResponseKey,
  StatefulCodeEnvironment,
  TurnDeliveryRouting,
  ImageDetail,
  TModelSpec,
  TFile,
  Agent,
  TUser,
  TurnFileConsumers,
  RepositoryInstructionMode,
  TCustomVisuals,
} from 'librechat-data-provider';
import type { GenericTool, LCToolRegistry, ToolMap, LCTool } from '@librechat/agents';
import type { AppConfig, IMongoFile, FileOwnerScope } from '@librechat/data-schemas';
import type { Response as ServerResponse } from 'express';
import type {
  TFileUpdate,
  ProvisionState,
  TFilterFilesByAgentAccess,
  TProvisionToCodeEnv,
  TProvisionToVectorDB,
  TAdoptLegacySearchEmbeddings,
  THasEntityEmbeddings,
  TCheckSessionsAlive,
  TLoadCodeApiKey,
} from './resources';
import type {
  ResolvedManualSkill,
  ResolvedAlwaysApplySkill,
  ResolvedSkillPrime,
  ResolvedSkillCatalog,
  TListSkillsByAccess,
  TGetSkillByName,
  SkillScope,
} from './skills';
import type {
  ServerRequest,
  RequestBody,
  EndpointDbMethods,
  EndpointTokenConfig,
  InitializeResultBase,
} from '~/types';
import type {
  RepositoryInstructionPrefetch,
  RepositoryInstructionSource,
} from '../code/instructions';
import type { ResolveLinkedInstructions, LinkedInstructionsFacts } from './instructions/linked';
import type { LCAvailableTools, RequestScopedMCPConnectionStore } from '../mcp/types';
import type { ContentTraversalLimitError } from '../protection/adapters/nested';
import type { SkillContentInput } from '../protection/adapters/submissions';
import type { ResolvedChatProjectContext } from '../projects/context';
import type { TextContentFragment } from '../protection/types';
import type { CheckAccessParams } from '../middleware/access';
import type { GetProjectFiles } from '../projects/resources';
import type { CodeContextEntry } from '~/files/code/priming';
import type { MCPToolAlias } from '~/tools/classification';
import type { CodeExecutionContext } from './execution';
import type { AgentExecutionContext } from './runtime';
import type { ParsedServerConfig } from '~/mcp/types';
import type { CodeApiUploadRegistry } from '~/utils';
import type { TurnUsage } from '~/insights/record';
import type { AgentPlugins } from '~/plugins';
import type { MCPSignIn } from '~/mcp/signin';
import type { TurnSource } from './scope';
import {
  hasSelectedSkills,
  injectSkillCatalog,
  resolveSkillCatalog,
  resolveManualSkills,
  resolveAlwaysApplySkills,
  selectSkillPrimesForTurn,
  unionPrimeAllowedTools,
  MAX_PRIMED_SKILLS_PER_TURN,
} from './skills';
import {
  isCodeFileToolName,
  registerCodeExecutionTools,
  registerFileAuthoringTools,
  isFileAuthoringToolDefinition,
  workspaceFileOperation,
} from './tools';
import {
  getToolName,
  hasGoogleSearchTool,
  hasProviderWebSearch,
  stripWebSearchPlugin,
  isProviderWebSearchTool,
  removeDeniedProviderTools,
} from './search';
import {
  MCP_ALL_PLACEHOLDER_PREFIX,
  normalizeServerName,
  requiresEphemeralUserConnection,
  splitMCPToolKey,
  normalizeAgentToolKeys,
} from '~/mcp/utils';
import {
  resolveAttachedWorkspaceCommandTimeoutMax,
  resolveAttachedWorkspaceCommandTimeoutDefault,
  workspaceTargetParameter,
} from '~/code/command';
import {
  resolveChatProjectFiles,
  resolveChatProjectPolicyFiles,
  toCanonicalProjectResource,
  toRuntimeFile,
} from '../projects/resources';
import {
  getContentTraversalFragments,
  isContentTraversalProtected,
  isContentTraversalLimitError,
} from '../protection/adapters/nested';
import {
  optionalChainWithEmptyCheck,
  extractLibreChatParams,
  getSafeErrorMetadata,
  getModelMaxTokens,
  getThreadData,
} from '~/utils';
import {
  grantedSkillIds,
  withholdSkills,
  narrowGrantedTools,
  omittedSignInServers,
} from '~/agents/authority/execution';
import {
  resolveAgentInferenceParameters,
  restoreAgentInferenceInput,
  retainAgentInferenceInput,
} from './inference';
import {
  recordConfiguredInstructions,
  captureConfiguredAdditionalInstructions,
} from './instructionTail';
import {
  formatChatProjectInstructions,
  hydrateChatProjectContextResources,
} from '../projects/context';
import {
  CodeInterpreterSpreadsheetUnavailableError,
  isFatalAgentInitializationError,
} from './errors';
import { assertChatProjectInstructions, ChatProjectResourcesChangedError } from '../projects/turn';
import { registerMCPSignInTools, selectMCPServerTools, unattendedMCPSignIns } from '~/mcp/signin';
import { AGENT_TEMPORAL_INSTRUCTIONS_KEY, getTemporalAgentInstructions } from './contextUpdates';
import { registerMemoryTools, memoryToolUsageGuard, agentHasInlineMemoryTools } from './memory';
import { extractAgentContent, extractSkillContent } from '../protection/adapters/submissions';
import { selectCodeFileGenerations, planCodeSnapshotMounts } from '~/files/code/destinations';
import { getGoogleInputTokenLimit, getGoogleOutputReserve } from '~/endpoints/google/llm';
import { createConfiguredContentInspector, inspectContent } from '../protection/runtime';
import { assertAgentAttachmentLimits, isModelBoundAttachmentFile } from './attachments';
import { registerAgentBuilderTools, resolveAgentBuilderWrites } from './builder';
import { generateArtifactsPrompt, generateVisualsPrompt } from '~/prompts';
import { assertModelBoundContent } from '../middleware/modelBoundContent';
import { createRepositoryInstructionPrefetch } from '~/code/instructions';
import { resolveAttachedWorkspaceReadFileLines } from '~/code/workspace';
import { workspaceLifecycleDefinitions } from '~/code/worktree-tools';
import { isValidInstructionsPromptLink } from './instructions/linked';
import { PARTIAL_RESOLVED_CONVERSATION } from './conversationSymbols';
import { getPromptTime, isDatedByConversation } from './promptCache';
import { isImplicitStatefulCodeRouteAvailable } from '~/code/config';
import { isEditableImageFile } from '~/tools/toolkits/imageContext';
import { hasImageEditResourceTool } from '~/tools/toolkits/mapping';
import { prepareQueuedFileSearchContext } from '~/files/rag/queued';
import { applyIntentLabels, sanitizeIntentLabels } from './intent';
import { prepareQueuedCodeFileContext } from '~/files/code/queued';
import { ContextPartKeys, contributeContext } from './systemParts';
import { filterDirectMcpToolAttachments } from './authorizeTools';
import { registerArtifactTools } from '~/exhibit/tools/register';
import { ContentFilterError } from '../middleware/contentFilter';
import { resolveToolRoleGrants } from '~/tools/rolePermissions';
import { createRequestAgentExecutionContext } from './runtime';
import { resolveTurnDeliveryRouting } from './files/delivery';
import { filterFilesByEndpointRuntimeConfig } from '~/files';
import { isTemporaryTurn } from '~/conversations/retention';
import { readUpstreamSource } from '~/auth/openid/upstream';
import { registerSubscribeTools } from './events/subscribe';
import { getCodeFileLocation } from '~/files/code/priming';
import { assertToolOptionsWithinLimits } from './options';
import { hasActiveFilePolicy } from '../protection/files';
import { registerScheduleTools } from '~/schedules/tools';
import { limitToolSurfaceForModel } from '~/tools/clamp';
import { resolveAgentCodeExecution } from '~/code/agent';
import { hasActiveFileFieldPolicy } from '~/protection';
import { applyBackgroundToolCalls } from './background';
import { admitCurrentFileBudget } from './files/budget';
import { keepsSkillReferences } from '~/skills/codeEnv';
import { deferByDefault } from './automations/settings';
import { allowsFileResource } from '~/files/consumers';
import { getKeyedServers } from './credentials/server';
import { applyDeferredToolLoading } from './deferral';
import { shouldGuideSkill } from '~/skills/learning';
import { applyTurnDelivery } from './files/delivery';
import { markProjectFile } from '~/files/rag/owner';
import { resolveVision } from '~/endpoints/vision';
import { filterAdminTools } from '~/tools/filter';
import { getAgentInferencePolicy } from './input';
import { nameRunProject } from './host/context';
import { resolveA2ATools } from './a2a/context';
import { getProviderConfig } from '~/endpoints';
import { readBranchFiles } from './chat/state';
import { withAgentPlugins } from './plugins';
import { primeResources } from './resources';
import { pinAgentModel } from './pin';

/** Legacy headroom when no explicit context limit or reserve ratio is used. */
const DEFAULT_RESERVE_RATIO = 0.05;

/**
 * Bytes these files spend against the endpoint's total-size allowance, counting a file
 * that appears in more than one set once. The sets overlap, an embedded attachment still
 * missing the active code route being the case in point, and they are merged with the
 * same deduplication downstream, so charging it twice spends an allowance the request
 * never uses and drops another file that fits.
 */
/**
 * Splits persistent files into those this request already screened and charged, and those
 * still to screen. A setup file can also be the turn's attachment, and the sets are merged
 * by id downstream, so charging it again against the remaining size allowance spends it
 * twice and drops another file that would have fit.
 */
export function partitionCommittedFiles<T extends { file_id?: string }>(
  files: T[],
  committed: Array<{ file_id?: string }>,
): { committed: T[]; pending: T[] } {
  const ids = new Set(
    committed.map((file) => file.file_id).filter((id): id is string => id != null),
  );
  const alreadyCommitted: T[] = [];
  const pending: T[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    if (file.file_id != null) {
      if (seen.has(file.file_id)) continue;
      seen.add(file.file_id);
    }
    if (file.file_id != null && ids.has(file.file_id)) {
      alreadyCommitted.push(file);
      continue;
    }
    pending.push(file);
  }
  return { committed: alreadyCommitted, pending };
}

function sumUniqueBytes(files: Array<{ file_id?: string; bytes?: number }>): number {
  const seen = new Set<string>();
  let total = 0;
  for (const file of files) {
    if (file.file_id != null) {
      if (seen.has(file.file_id)) {
        continue;
      }
      seen.add(file.file_id);
    }
    total += file.bytes ?? 0;
  }
  return total;
}

const temporalSpecialVarRegex = /{{\s*(current_date|current_datetime|iso_datetime)\s*}}/i;
/** Those of them that state the time of day. */
const timeSpecialVarRegex = /{{\s*(current_datetime|iso_datetime)\s*}}/i;
const geminiModelVersionRegex = /^gemini-(\d+)(?:\.(\d+))?(?:-|$)/;
const googleToolCombinationTextModels = [
  'gemini-helium',
  'gemini-3-flash-preview',
  'gemini-3-pro-preview',
  'gemini-3.1-flash-lite',
  'gemini-3.1-pro-preview',
];
const googleToolCombinationExcludedModalityRegex =
  /(?:^|-)image(?:-|$)|(?:^|-)live(?:-|$)|(?:^|-)tts(?:-|$)/;

function assertResolvedSkillContentAllowed(
  skills: readonly SkillContentInput[],
  filters: NonNullable<ServerRequest['config']>['filters'] | undefined,
): void {
  const pii = filters?.skills?.pii;
  if (!hasActivePiiPatterns(pii) || skills.length === 0) {
    return;
  }

  const inspectionSession = createConfiguredContentInspector({ filters })?.createSession();
  if (inspectionSession == null) {
    return;
  }
  const selectedFields = pii?.fields == null ? null : new Set<string>(pii.fields);
  const selected = (field: string): boolean => selectedFields == null || selectedFields.has(field);
  const traversalErrors: ContentTraversalLimitError[] = [];
  let firstFinding: ReturnType<typeof inspectionSession.inspect> = null;
  for (const skill of skills) {
    const projected: SkillContentInput = {
      ...(selected('name') && { name: skill.name }),
      ...(selected('display_title') && { displayTitle: skill.displayTitle }),
      ...(selected('description') && { description: skill.description }),
      ...(selected('category') && { category: skill.category }),
      ...(selected('instructions') && {
        body: skill.body,
        instructions: skill.instructions,
      }),
      ...(selected('imported_text') && { importedText: skill.importedText }),
      ...(selected('frontmatter') && { frontmatter: skill.frontmatter }),
      ...((selected('file_name') || selected('file_text')) && {
        files: skill.files?.map((file) => ({
          ...(selected('file_name') && { name: file?.name, filename: file?.filename }),
          ...(selected('file_text') && { text: file?.text, content: file?.content }),
        })),
      }),
    };
    let fragments: readonly TextContentFragment[];
    try {
      fragments = extractSkillContent(projected);
    } catch (error) {
      if (!isContentTraversalLimitError(error)) {
        throw error;
      }
      fragments = getContentTraversalFragments(error);
      traversalErrors.push(error);
    }
    const finding = inspectionSession.inspect(fragments);
    if (finding != null) {
      firstFinding ??= finding;
      if (!inspectionSession.hasAuditRules) {
        throw new ContentFilterError(finding);
      }
    }
  }
  if (firstFinding != null) {
    throw new ContentFilterError(firstFinding);
  }
  const protectedTraversal = traversalErrors.find((error) =>
    isContentTraversalProtected({ error, filters }),
  );
  if (protectedTraversal != null) {
    throw protectedTraversal;
  }
}

function hasTemporalSpecialVars(text: string): boolean {
  return temporalSpecialVarRegex.test(text);
}

function addProjectFilesToFileSearch(
  resources: AgentToolResources | undefined,
  files: readonly TFile[] | undefined,
  effectiveToolNames: readonly string[],
  appConfig: AppConfig | undefined,
  fileSearchAvailable?: boolean,
  provisionState?: ProvisionState,
): { resources: AgentToolResources | undefined; provisionState?: ProvisionState } {
  if (files == null || files.length === 0) {
    return { resources, provisionState };
  }
  const capabilities = appConfig?.endpoints?.[EModelEndpoint.agents]?.capabilities ?? [];
  if (!capabilities.includes(AgentCapabilities.file_search)) {
    return { resources, provisionState };
  }
  if (fileSearchAvailable === false) {
    return { resources, provisionState };
  }
  if (!effectiveToolNames.includes(Tools.file_search)) {
    return { resources, provisionState };
  }
  const current = resources?.[EToolResources.file_search] ?? {};
  const currentFiles = current.files ?? [];
  const seen = new Set(currentFiles.map((file) => file.file_id));
  const projectFiles: TFile[] = [];
  const queuedIds = new Set(provisionState?.vectorDBFiles.map((file) => file.file_id));
  for (const file of files) {
    if (!seen.has(file.file_id)) {
      projectFiles.push(file);
      seen.add(file.file_id);
    }
    if (
      file.embedded === true ||
      file.metadata?.searchDestination !== true ||
      !canToolResourceConsume(EToolResources.file_search, file.type) ||
      queuedIds.has(file.file_id)
    ) {
      continue;
    }
    provisionState ??= {
      codeEnvFiles: [],
      vectorDBFiles: [],
      aliveFileIds: new Set(),
      agentScopedFileIds: new Set(),
    };
    provisionState.vectorDBFiles.push(file);
    queuedIds.add(file.file_id);
  }
  if (projectFiles.length === 0) {
    return { resources, provisionState };
  }
  return {
    provisionState,
    resources: {
      ...(resources ?? {}),
      [EToolResources.file_search]: {
        ...current,
        files: currentFiles.concat(projectFiles),
      },
    },
  };
}

async function resolveRuntimeProjectFiles({
  context,
  scope,
  getProjectFiles,
  filters,
}: {
  context: ResolvedChatProjectContext;
  scope: FileOwnerScope;
  getProjectFiles: GetProjectFiles;
  filters?: AppConfig['filters'];
}): Promise<TFile[]> {
  nameRunProject(context.projectId);
  const files = await resolveChatProjectFiles({
    files: context.files,
    resources: context.resources,
    tenantId: scope.tenantId ?? undefined,
    getProjectFiles,
  });
  if (!hasActiveFilePolicy(filters) || files.length === 0) {
    return files.map(markProjectFile);
  }
  const ready = new Set(files.map((file) => file.file_id));
  const policyFiles = await resolveChatProjectPolicyFiles({
    files: context.files.filter((file) => ready.has(file.file_id)),
    tenantId: scope.tenantId ?? undefined,
    getProjectFiles,
  });
  const admittedById = new Map(context.resources.map((resource) => [resource.file_id, resource]));
  if (policyFiles.length !== files.length) {
    throw new ChatProjectResourcesChangedError();
  }
  for (const file of policyFiles) {
    const admitted = admittedById.get(file.file_id);
    const current = toCanonicalProjectResource(file);
    if (
      admitted?.availability !== 'ready' ||
      current.availability !== 'ready' ||
      current.identity !== admitted.identity ||
      current.version !== admitted.version
    ) {
      throw new ChatProjectResourcesChangedError();
    }
  }
  assertModelBoundContent({ filters, files: policyFiles });
  return policyFiles.map((file) => markProjectFile(toRuntimeFile(file)));
}

/**
 * The request middleware already read this conversation once (`null` = looked up, absent).
 * A stored document without `files` genuinely has none; only the branded lineage-only
 * partial from a bound agent-event continuation cannot speak for the database.
 */
export function readResolvedConversationFiles(
  runtime: Pick<AgentExecutionContext, 'resolvedConversation'>,
  conversationId: string,
): string[] | undefined {
  if (!Object.prototype.hasOwnProperty.call(runtime, 'resolvedConversation')) {
    return undefined;
  }
  const resolved = runtime.resolvedConversation;
  if (resolved === null) {
    return [];
  }
  if (
    resolved == null ||
    resolved.conversationId !== conversationId ||
    (resolved as Record<symbol, unknown>)[PARTIAL_RESOLVED_CONVERSATION] === true
  ) {
    return undefined;
  }
  return resolved.files ?? [];
}

/**
 * The files the conversation leaves out, from the same earlier read. `undefined` when that read
 * cannot speak for the database, as for `readResolvedConversationFiles`.
 */
export function readResolvedExcludedFiles(
  runtime: Pick<AgentExecutionContext, 'resolvedConversation'>,
  conversationId: string,
): string[] | undefined {
  if (!Object.prototype.hasOwnProperty.call(runtime, 'resolvedConversation')) {
    return undefined;
  }
  const resolved = runtime.resolvedConversation;
  if (resolved === null) {
    return [];
  }
  if (
    resolved == null ||
    resolved.conversationId !== conversationId ||
    (resolved as Record<symbol, unknown>)[PARTIAL_RESOLVED_CONVERSATION] === true
  ) {
    return undefined;
  }
  return resolved.excludedFiles ?? [];
}

export interface ResolveResendToolResourcesParams {
  /** Tool names as configured on the agent. */
  tools?: string[] | null;
  /** `execute_code` capability AND the caller's `RUN_CODE` grant. */
  codeEnvAvailable: boolean;
  /**
   * `file_search` capability AND the caller's `FILE_SEARCH` grant. `undefined`
   * where the caller resolved neither, which leaves priming as it was.
   */
  fileSearchAvailable?: boolean;
}

/**
 * Tool resources whose prior-turn files this run re-hydrates on resend.
 *
 * Both role-gated tools are filtered here rather than after hydration, because
 * priming is not free: the files are read, their usage counters are bumped, and
 * they are primed into `tool_resources` for a tool the loader is about to drop.
 * Each flag is the deployment capability AND the role grant, so this reaches the
 * same verdict the loader will.
 */
export function resolveResendToolResources({
  tools,
  codeEnvAvailable,
  fileSearchAvailable,
}: ResolveResendToolResourcesParams): Set<EToolResources> {
  const toolResourceSet = new Set<EToolResources>();
  for (const tool of tools ?? []) {
    if (isCodeFileToolName(tool) && !codeEnvAvailable) {
      continue;
    }
    if (tool === Tools.file_search && fileSearchAvailable === false) {
      continue;
    }
    if (isCodeFileToolName(tool)) {
      toolResourceSet.add(EToolResources.execute_code);
    }
    if (EToolResources[tool as keyof typeof EToolResources]) {
      toolResourceSet.add(EToolResources[tool as keyof typeof EToolResources]);
    }
  }
  return toolResourceSet;
}

function hasToolDefinition(toolDefinitions: LCTool[] | undefined, name: string): boolean {
  return toolDefinitions?.some((toolDefinition) => toolDefinition.name === name) === true;
}

/**
 * Resolves the `WEB_SEARCH` grant for provider-native search.
 *
 * A caller-supplied resolver wins, so a route that memoizes grants on its own
 * request — and reaches here with `runtime` and no `req` — joins that read
 * instead of issuing another. Without one, the grant is resolved for `user`
 * through `db.getRoleByName`; with neither there is no role to consult.
 *
 * Fails closed: a resolver that throws denies.
 */
async function resolveWebSearchGrant({
  req,
  user,
  resolve,
  getRoleByName,
}: {
  req?: TurnSource;
  user?: CheckAccessParams['user'] | null;
  resolve?: () => Promise<boolean>;
  getRoleByName?: CheckAccessParams['getRoleByName'];
}): Promise<boolean> {
  try {
    if (resolve != null) {
      return await resolve();
    }
    if (getRoleByName == null) {
      return true;
    }
    const grants = await resolveToolRoleGrants({
      req,
      user,
      getRoleByName,
      context: 'initializeAgent',
    });
    return grants.webSearch;
  } catch {
    logger.error(
      `[initializeAgent][User: ${user?.id}] Failed to resolve the WEB_SEARCH grant; denying provider-native web search`,
    );
    return false;
  }
}

function normalizeGoogleModelName(model: string): string {
  const normalized = model.trim().toLowerCase();
  return normalized.split('/').pop() ?? normalized;
}

function isKnownGoogleToolCombinationTextModel(model: string): boolean {
  return googleToolCombinationTextModels.some(
    (knownModel) => model === knownModel || model.startsWith(`${knownModel}-`),
  );
}

function isGemini35OrLater(model: string): boolean {
  const match = geminiModelVersionRegex.exec(model);
  if (!match) {
    return false;
  }
  const major = Number(match[1]);
  const minor = Number(match[2] ?? '0');
  return major > 3 || (major === 3 && minor >= 5);
}

function supportsGoogleToolCombination(model: unknown): boolean {
  if (typeof model !== 'string') {
    return false;
  }
  const normalized = normalizeGoogleModelName(model);
  if (googleToolCombinationExcludedModalityRegex.test(normalized)) {
    return false;
  }
  return isKnownGoogleToolCombinationTextModel(normalized) || isGemini35OrLater(normalized);
}

function isGoogleToolCombinationProvider(provider?: string): boolean {
  return provider === Providers.GOOGLE || provider === Providers.VERTEXAI;
}

function shouldIncludeGoogleServerSideToolInvocations({
  provider,
  hasProviderTools,
  hasAgentTools,
}: {
  provider?: string;
  hasProviderTools: boolean;
  hasAgentTools: boolean;
}): boolean {
  return isGoogleToolCombinationProvider(provider) && hasProviderTools && hasAgentTools;
}

function assertGoogleToolCombinationSupport(model: unknown): void {
  if (!supportsGoogleToolCombination(model)) {
    throw new Error(`{ "type": "${ErrorTypes.GOOGLE_TOOL_CONFLICT}"}`);
  }
}

function enableGoogleServerSideToolInvocations({
  agent,
  llmConfig,
}: {
  agent: Agent;
  llmConfig: Record<string, unknown>;
}): void {
  llmConfig.includeServerSideToolInvocations = true;
  if (agent.model_parameters) {
    (agent.model_parameters as Record<string, unknown>).includeServerSideToolInvocations = true;
  }
}

function resolveProviderToolConflicts({
  provider,
  tools,
  toolDefinitions,
  webSearchDenied = false,
}: {
  provider?: string;
  tools?: unknown[];
  toolDefinitions?: LCTool[];
  /**
   * Whether the build turned native web search on for a role that denies
   * `WEB_SEARCH.USE`. The built tool is stripped, which holds however the build
   * was asked for it.
   */
  webSearchDenied?: boolean;
}): unknown[] | undefined {
  if (!tools?.length) {
    return tools;
  }

  if (!webSearchDenied && !hasToolDefinition(toolDefinitions, Tools.web_search)) {
    return tools;
  }

  const shouldRemoveTool = (tool: unknown): boolean => {
    if (webSearchDenied) {
      return isProviderWebSearchTool(tool);
    }
    if (provider === Providers.ANTHROPIC) {
      return getToolName(tool) === Tools.web_search;
    }
    if (provider === Providers.GOOGLE || provider === Providers.VERTEXAI) {
      return hasGoogleSearchTool(tool);
    }
    return false;
  };

  let removed = 0;
  const resolvedTools = tools.filter((tool) => {
    const shouldRemove = shouldRemoveTool(tool);
    if (shouldRemove) {
      removed += 1;
    }
    return !shouldRemove;
  });

  if (removed > 0) {
    logger.debug(
      webSearchDenied
        ? `[initializeAgent] Removed ${removed} ${provider} native web search tool(s); role denies WEB_SEARCH.`
        : `[initializeAgent] Removed ${removed} ${provider} native web search tool(s); LibreChat web_search is enabled.`,
    );
  }

  return resolvedTools;
}

/**
 * Extended agent type with additional fields needed after initialization
 */
export type InitializedAgent = Agent & {
  /** The saved agent this was set up from, which a paused team is compared with. */
  source?: Agent;
  /** Request-resolved Azure identity for self-summarization; never persisted on the agent. */
  azureOptions?: InitializeResultBase['azureOptions'];
  tools: GenericTool[];
  /** @deprecated use requestAttachments or agentContextAttachments based on sharing semantics. */
  attachments: IMongoFile[];
  /** Message files admitted for this agent, including historical files when resend is enabled. */
  requestAttachments: IMongoFile[];
  /** Only hydrated attachments from the current request; excludes history and agent setup files. */
  currentRequestAttachments: TFile[];
  /** Files attached to this agent's permanent context via tool_resources. */
  agentContextAttachments: IMongoFile[];
  /** File-reading tools this turn runs, which decide when a tool-routed file falls back to text. */
  fileConsumers?: TurnFileConsumers;
  toolContextMap: Record<string, unknown>;
  dynamicToolContextMap?: Record<string, unknown>;
  /** Its instructions state the time of day at which the conversation started. */
  statesTime?: boolean;
  maxContextTokens: number;
  /** Input budget after output reservation and input limits, before any headroom. */
  baseContextTokens?: number;
  useLegacyContent: boolean;
  resendFiles: boolean;
  /** Files the conversation leaves out of this turn, for the history replay to honor as this
   *  initialization did. Absent when it leaves none out. */
  excludedFiles?: string[];
  /** Detail level LibreChat encodes image content blocks with, from the agent's
   * model parameters. Absent when the agent does not configure one. */
  imageDetail?: ImageDetail;
  /** Whether the agent's model reads images, as the agent, its spec or librechat.yaml declares
   *  it; `false` gives it a text note in place of each image. Absent when nothing is declared. */
  vision?: boolean;
  /** How this agent receives its attachments this turn, settled once every routing input is final. */
  deliveryRouting: TurnDeliveryRouting;
  tool_resources?: AgentToolResources;
  userMCPAuthMap?: Record<string, Record<string, string>>;
  /** Tool map for ToolNode to use when executing tools (required for PTC) */
  toolMap?: ToolMap;
  /** Tool registry for PTC and tool search (only present when MCP tools with env classification exist) */
  toolRegistry?: LCToolRegistry;
  /** Run-scoped MCP tool definitions for request-scoped servers. */
  mcpAvailableTools?: Record<string, LCAvailableTools>;
  /** Run-scoped MCP connections for request-scoped servers. */
  requestScopedConnections?: RequestScopedMCPConnectionStore;
  /** Serializable tool definitions for event-driven execution */
  toolDefinitions?: LCTool[];
  /** Tool names the agent asked for, before loading; tells an unavailable tool from a removed one. */
  selectedToolNames?: string[];
  /** Binds the agents SDK's dispatcher tool (set by the turn context's tool plan). */
  toolDispatch?: boolean;
  /** Tools as loaded, before a turn-context tool plan replaced them; isolated subagents keep these. */
  liveTools?: { toolDefinitions?: LCTool[]; toolRegistry?: LCToolRegistry };
  /** Both-direction identity aliases for MCP tools whose key spelling changed */
  mcpToolAliases?: MCPToolAlias[];
  /** Precomputed flag indicating if any tools have defer_loading enabled (for efficient runtime checks) */
  hasDeferredTools?: boolean;
  /**
   * Names of this agent's tools that were injected with the `run_in_background`
   * param (capability enabled AND per-tool opt-in AND eligible). Threaded to the
   * tool executor via `configurable` so it can enforce the per-tool background
   * opt-in and gate the `check_background_task` poll tool at execution time.
   */
  backgroundToolNames?: string[];
  /**
   * Names of this agent's tools that received the host-injected `intent`
   * param (capability enabled AND opted in AND eligible). Threaded to the
   * tool executor via `configurable` so the arg is stripped before invoking
   * tools that don't declare it, and stripped from schemas a self-spawn
   * child or PTC sandbox inherits. SDK-native intent schemas are the tools'
   * own and are never listed here.
   */
  intentToolNames?: string[];
  /** Marker-verified tool names whose model-authored intent labels are safe compaction guidance. */
  semanticIntentToolNames?: string[];
  /** Tool names whose unverified schemas veto global semantic-intent trust for same-name calls. */
  semanticIntentBlockedToolNames?: string[];
  /** Whether the inline memory tools (`set_memory`/`delete_memory`) were
   *  registered for this agent. Authoritative LibreChat-only signal of the
   *  inline memory opt-in for the execution path, since some contexts hold the
   *  initialized config (the `memory` marker already expanded out of `tools`)
   *  rather than the raw agent document. */
  memoryToolsRegistered?: boolean;
  /** Whether the actions capability is enabled (resolved during tool loading) */
  actionsEnabled?: boolean;
  /**
   * The COMPLETE accessible-server audit this initialization resolved (via
   * the agent-key or skill-prime heal). Retained so deferred/event-driven
   * execution reuses the same snapshot instead of repeating the merged
   * registry read — a transient failure there would fail-closed a tool the
   * turn already advertised from the successful first audit.
   */
  accessibleMcpServerNames?: readonly string[];
  /** Maximum characters allowed in a single tool result before truncation. */
  maxToolResultChars?: number;
  /** Response field to read model reasoning from for custom OpenAI-compatible endpoints. */
  reasoningKey?: ReasoningResponseKey;
  /** Whether to reconstruct `reasoning_content` from persisted history across turns (custom endpoint opt-in). */
  includeReasoningHistory?: boolean;
  /**
   * Whether the code-execution environment is available *for this agent*.
   * Narrower than the incoming `params.codeEnvAvailable` admin flag — this
   * is `admin_capability_enabled && agent.tools.includes('execute_code')`,
   * computed once here so downstream code (`injectSkillCatalog`,
   * `enrichWithSkillConfigurable`, `primeInvokedSkills`) doesn't have to
   * re-scan the tool list on every runtime handler invocation.
   * Authoritative for both persisted and ephemeral agents: the
   * ephemeral-agent toggle is reconciled into `agent.tools` upstream
   * (`packages/api/src/agents/added.ts`), so the check is uniform.
   */
  codeEnvAvailable: boolean;
  /**
   * Whether stateful code sessions are active *for this agent*: the admin
   * `stateful_code_sessions` capability AND the agent's builder opt-in
   * (`agent.stateful_code_sessions`) AND `codeEnvAvailable`. Resolved once
   * here and carried with the agent so execution routing never needs a
   * graph-global stateful flag.
   */
  statefulCodeSessions: boolean;
  /** Sharing scope for this agent's stateful code environment. */
  statefulCodeEnvironment: Agent['stateful_code_environment'];
  /** Trusted partition for transient code session ids and file references. */
  codeSessionKey: string;
  /** Trusted endpoint/profile context for artifact processing and runtime tools. */
  codeExecutionContext: CodeExecutionContext;
  /** Whether host-side skill file authoring is available for this agent/run. */
  skillAuthoringAvailable: boolean;
  /** Whether the provider's own web search or URL retrieval is on for this agent. */
  providerWebSearch?: boolean;
  /** Host-side file authoring tool names registered for this run. */
  fileAuthoringToolNames?: Set<string>;
  /** Accessible skill IDs for ACL checking at execute time */
  accessibleSkillIds?: import('mongoose').Types.ObjectId[];
  /**
   * Names of skills the runtime can resolve, mirroring `accessibleSkillIds`.
   * Surfaced to the runtime so handlers like `read_file` can decide if a
   * `{firstSegment}/...` path refers to a real skill (vs. a code-env path
   * that should be routed to the bash fallback) without an extra DB lookup.
   */
  activeSkillNames?: Set<string>;
  /** Carried to the tool handlers, which decide at each call whether a skill may be used. */
  skillScope?: SkillScope;
  /** The skills the catalog showed the model. */
  shownSkillIds?: string[];
  /** Number of skills in the catalog (used to determine if SkillTool should be registered) */
  skillCount?: number;
  /**
   * Skills the user manually invoked for this turn via the `$` popover, resolved
   * to their SKILL.md bodies. The AgentClient injects these as meta user
   * messages right before the latest user message in the LLM's formatted
   * message array — deterministic priming without a tool roundtrip.
   */
  manualSkillPrimes?: ResolvedManualSkill[];
  /**
   * Skills auto-primed this turn because their `always-apply` frontmatter
   * flag is set. Resolved against the same `accessibleSkillIds` set and
   * subjected to the same active-state / ACL filters as the catalog, then
   * handed to the AgentClient for splicing alongside manual primes. Their
   * `allowedTools` entries also union into the agent's effective tool set
   * via `unionPrimeAllowedTools` (same pipeline as manual primes).
   */
  alwaysApplySkillPrimes?: ResolvedAlwaysApplySkill[];
  /**
   * Pre-uploaded code-env file refs from `tool_resources.execute_code`
   * (carries the conversation's prior-turn generated artifacts and any
   * user uploads). Captured by the `loadTools` callback; the AgentClient
   * merges these across all run agents into `Graph.sessions[EXECUTE_CODE]`
   * before run start so the very first `execute_code` / `bash_tool` call
   * sees them as `_injected_files`. Without this seed the agents-side
   * `CodeExecutor` falls back to `/files/{session_id}` — but `session_id`
   * is itself only populated by a previous successful execution, so on
   * call #1 the sandbox can't see the files at all.
   */
  primedCodeFiles?: import('@librechat/agents').CodeEnvFile[];
  /** Files the primed code-file note described on an attached workspace, so the note can be
   *  rebuilt once attachments are copied in (`primeWorkspaceAttachments`). */
  codeContextEntries?: CodeContextEntry[];
  /**
   * Resolved token/pricing config for this agent's endpoint (admin static
   * `tokenConfig` and/or fetched custom-endpoint config). Surfaced from the
   * provider `getOptions` result so the AgentClient bills, prices, and resolves
   * context limits with the same numbers the UI shows — not default rates.
   */
  endpointTokenConfig?: EndpointTokenConfig;
  /** Warnings from lazy file provisioning (e.g., failed uploads) */
  provisionWarnings?: string[];
  /** State for deferred file provisioning — actual uploads happen at tool invocation time */
  provisionState?: ProvisionState;
  /** Facts about a resolved `instructionsPrompt` link, shaped per source. Never persisted. */
  instructionsPromptFacts?: LinkedInstructionsFacts;
};

export const DEFAULT_MAX_CONTEXT_TOKENS = 32000;
/** `endpoint` is the agent's provider, which can be the name of a custom endpoint. */
export type AgentEndpointOption = Partial<Omit<TEndpointOption, 'endpoint'>> & {
  endpoint?: string | null;
};

/**
 * Parameters for initializing an agent
 * Matches the CJS signature from api/server/services/Endpoints/agents/agent.js
 */
export interface InitializeAgentParams {
  /** Cancellation signal owned by the run performing initialization. */
  signal?: AbortSignal;
  /** Explicit transport-free execution state. */
  runtime?: AgentExecutionContext;
  /**
   * The chat run's scope. What a run's grant allows is found by this object, so a run that has
   * one passes it even where it also passes `runtime`.
   */
  req?: TurnSource;
  /** Deprecated response adapter retained only for source compatibility. */
  res?: ServerResponse;
  /** Agent to initialize */
  agent: Agent;
  /** Conversation ID (optional) */
  conversationId?: string | null;
  /** Parent message ID for determining the current thread (optional) */
  parentMessageId?: string | null;
  /** Normalized body used by MCP runtime placeholders during tool discovery. */
  requestBody?: RequestBody;
  /** Request files */
  requestFiles?: IMongoFile[];
  /** Stored files that the messages of this turn name and whose content the caller gives the model
   *  itself. As with files of earlier turns, the tools of the agent can use them. */
  namedFileIds?: string[];
  /** Host-authorized, hydrated inputs for an isolated execution. Suppresses parent history reads. */
  authorizedRunFiles?: readonly TFile[];
  /** Function to load agent tools */
  loadTools?: (params: {
    provider: string;
    agentId: string;
    tools: string[];
    actions?: string[];
    model: string | null;
    tool_options: AgentToolOptions | undefined;
    /** The tools and servers that use one of the agent's secrets, and then no other key. */
    secret_tools: string[] | undefined;
    tool_resources: AgentToolResources | undefined;
    /** The agent's saved preference; `off` lets the loader skip reading the instructions. */
    repositoryInstructions?: RepositoryInstructionMode;
    prefetchRepositoryInstructions?: RepositoryInstructionPrefetch;
    requestBody?: RequestBody;
    /** Trusted endpoint/profile resolved for this agent before any code-file priming. */
    codeExecutionContext: CodeExecutionContext;
    /** The conversation's "No workspace" decision removed this agent's code tools. */
    attachedEnvironmentOptOut?: boolean;
    /** Full accessible MCP server names (operator + user DB) when the heal
     *  already fetched them — lets execution-side collision guards see
     *  cross-tier shadowing without another registry round-trip. */
    accessibleMcpServerNames?: readonly string[];
  }) => Promise<{
    /** Full tool instances (only present when definitionsOnly=false) */
    tools?: GenericTool[];
    toolContextMap?: Record<string, unknown>;
    dynamicToolContextMap?: Record<string, unknown>;
    userMCPAuthMap?: Record<string, Record<string, string>>;
    toolRegistry?: LCToolRegistry;
    mcpAvailableTools?: Record<string, LCAvailableTools>;
    requestScopedConnections?: RequestScopedMCPConnectionStore;
    /** Serializable tool definitions for event-driven mode */
    toolDefinitions?: LCTool[];
    hasDeferredTools?: boolean;
    /** Whether the `deferred_tools` capability is enabled for this agent's run. */
    deferredToolsEnabled?: boolean;
    /** Whether the loader kept the `agent_builder` marker (capability on, role allowed). */
    agentBuilderEnabled?: boolean;
    /** The same for the `artifact_tools` marker, which also needs an artifact origin. */
    artifactToolsEnabled?: boolean;
    /** The agent carries the `schedule` marker and the loader allowed it. */
    scheduleToolsEnabled?: boolean;
    /** The same for the `subscribe` marker, which also needs events to be on. */
    subscribeToolsEnabled?: boolean;
    mcpToolAliases?: MCPToolAlias[];
    /** MCP servers the load went without because the user has to sign in. */
    mcpSignIns?: MCPSignIn[];
    actionsEnabled?: boolean;
    /** Action tool names backed by OAuth — excluded from background dispatch. */
    oauthActionToolNames?: string[];
    /**
     * Pre-uploaded code-env file refs for the agent's
     * `tool_resources.execute_code`. Bubbled up so the run host can seed
     * `Graph.sessions[EXECUTE_CODE]` before the first tool call —
     * otherwise `_injected_files` is empty on call #1 and prior-turn
     * artifacts don't reach the sandbox.
     */
    primedCodeFiles?: import('@librechat/agents').CodeEnvFile[];
    /** Structured form of the primed code-file note on an attached workspace. */
    codeContextEntries?: CodeContextEntry[];
    /** Live workspace binding resolved by the execution-side loader. */
    codeExecutionContext?: CodeExecutionContext;
    repositoryInstructionSource?: RepositoryInstructionSource;
  } | null>;
  /** Endpoint option (contains model_parameters and endpoint info) */
  endpointOption?: AgentEndpointOption;
  /** The model spec this agent runs under: the conversation's for the primary agent, the added
   *  pane's for its agent, a handoff target's own. Its `vision` outranks the endpoint config. */
  modelSpec?: TModelSpec | null;
  /** Set of allowed providers */
  allowedProviders: Set<string>;
  /** Whether this is the initial agent */
  isInitialAgent?: boolean;
  /** Enables authoritative ChatProject guidance/resources for conversation graph agents. */
  useChatProjectContext?: boolean;
  /** For an agent that does not see when the messages were sent: its prompt states the time of the turn. */
  datedByTurn?: boolean;
  /** `false` when the first agent of the run does not use a project's instructions, which then
   *  reach none of the others. The project's files stay available. */
  useProjectInstructions?: boolean;
  /** Servers of the person's plugins, by name. Their tools are added to the agent's own. */
  pluginServers?: readonly string[];
  /** Accessible skill IDs for this user (pre-computed by the caller via ACL query) */
  accessibleSkillIds?: import('mongoose').Types.ObjectId[];
  /** Whether skill file authoring should be exposed even before a user has viewable skills. */
  skillAuthoringAvailable?: boolean;
  /** Whether the code execution environment is available (execute_code capability enabled) */
  codeEnvAvailable?: boolean;
  /**
   * Whether `file_search` is available to this caller — the capability AND the
   * `FILE_SEARCH` role grant. Read only when re-hydrating a conversation's
   * prior-turn files: `false` skips priming resources for a tool the loader will
   * drop anyway. Absent leaves priming unconditional, so a caller that has not
   * resolved the grant keeps its current behavior.
   */
  fileSearchAvailable?: boolean;
  /**
   * Resolves this caller's `WEB_SEARCH` role grant for provider-native web search.
   * Called only when the built provider config turns native search on, so an
   * agent without it costs no role read. Callers that reach `initializeAgent`
   * with `runtime` and no `req` — the OpenAI-compatible and Responses routes —
   * pass one that joins the grants their request already memoizes. Absent, the
   * grant is resolved from `db.getRoleByName`.
   */
  resolveWebSearchGrant?: () => Promise<boolean>;
  /** With none supplied, a linked agent falls back to empty instructions. */
  resolveLinkedInstructions?: ResolveLinkedInstructions;
  /**
   * Whether resolving `agent.instructionsPrompt` should record a usage
   * generation on the linked prompt group. Defaults to `true`. Callers on the
   * resume path set this to `false` because the turn that already counted the
   * generation is being replayed, not repeated.
   */
  recordLinkedPromptUsage?: boolean;
  /**
   * Whether the `run_in_background` capability is enabled for this run. When
   * true, tools the agent opted in via `tool_options[name].run_in_background`
   * (plus the background-native code pair, unless explicitly opted out) get a
   * `run_in_background` schema param and the `check_background_task` poll
   * tool is registered.
   */
  backgroundToolsAvailable?: boolean;
  /** Nothing a tool does in the background outlasts the run: its caller gets no later turn. */
  backgroundEndsWithRun?: boolean;
  /**
   * Whether the `tool_intents` capability is enabled for this run. When true,
   * tools opted in via `tool_options[name].describe_intent` (native host
   * tools default on) get an `intent` string injected as the FIRST schema
   * property, rendered by the client as the call's live status label.
   */
  toolIntentsAvailable?: boolean;
  /** Whether the agent is told how to draw visuals: the `visuals` capability is on, and whoever
   *  shows this run's answer draws them. */
  visualsAvailable?: boolean;
  /** Set when it is also told how to draw one itself, with the limits that it has to keep to. */
  customVisuals?: TCustomVisuals;
  /** Whether stateful code sessions are available (stateful_code_sessions capability enabled) */
  statefulSessionsAvailable?: boolean;
  /** Explicit deployment allowlist for request types that do not carry LibreChat config on req. */
  allowedStatefulCodeEnvironments?: readonly StatefulCodeEnvironment[];
  /** Whether inline memory tools are available (memory capability enabled, memory
   *  configured, and the user permitted). When true and the agent lists the `memory`
   *  capability, `set_memory` + `delete_memory` are registered for the LLM. */
  memoryAvailable?: boolean;
  /** Per-user skill active/inactive overrides for filtering the skill catalog. */
  skillStates?: Record<string, boolean>;
  /** Admin-configured default for shared skills (`true` = shared skills auto-activate). */
  defaultActiveOnShare?: boolean;
  /**
   * Skill names the user invoked manually for this turn via the `$` popover.
   * Resolved here (ACL + active-state filtered) and attached to the returned
   * InitializedAgent as `manualSkillPrimes` for the AgentClient to inject as
   * meta user messages before the LLM call.
   */
  manualSkills?: string[];
}

/**
 * Database methods required for agent initialization
 * Most methods come from data-schemas via createMethods()
 * getConvoFiles not yet in data-schemas but included here for consistency
 */
export interface InitializeAgentDbMethods extends EndpointDbMethods {
  turnUsage?: TurnUsage;
  /**
   * Names of every MCP server the user can reach (operator config + user DB).
   * Consulted by the legacy-key heal ONLY when a configured name needs
   * normalization: collision detection must see user-DB servers, or healing a
   * raw key could produce a key that direct-first resolution routes to a
   * different (DB) server. Optional — without it the heal falls back to the
   * operator-config names.
   */
  getAccessibleMcpServerNames?: (userId?: string, role?: string) => Promise<string[]>;
  /** Current account's registry entries, including consume-only access through shared agents. */
  getAccessibleMCPServers?: (
    userId: string,
    role?: string,
  ) => Promise<Record<string, ParsedServerConfig>>;
  /** Record usage without rehydrating the inspected file snapshot. */
  recordFilesUsage: (files: readonly { file_id: string }[], owner: FileOwnerScope) => Promise<void>;
  /** Get owner-scoped project files with optional content. */
  getProjectFiles: GetProjectFiles;
  /** Get files from database */
  getFiles: (filter: unknown, sort: unknown, select: unknown) => Promise<unknown[]>;
  /** Filter files by agent access permissions (ownership or agent attachment) */
  filterFilesByAgentAccess?: TFilterFilesByAgentAccess;
  /** Get tool files by IDs (user-uploaded files only, code files handled separately) */
  getToolFilesByIds: (
    fileIds: string[],
    toolSet: Set<EToolResources>,
    ownerScope?: FileOwnerScope,
  ) => Promise<unknown[]>;
  /** Get conversation file IDs; with `user`, only from a conversation of theirs */
  getConvoFiles: (conversationId: string, user?: string) => Promise<string[] | null>;
  /** The file ids the conversation leaves out of later turns. Read only when the request did
   *  not already load the conversation. */
  getConvoExcludedFiles?: (conversationId: string, user?: string) => Promise<string[] | null>;
  /** Get code-generated files by conversation ID and the file_ids
   *  referenced from messages in the current thread (collected via
   *  `messages.files[].file_id` during thread walk). */
  getCodeGeneratedFiles?: (
    conversationId: string,
    threadFileIds?: string[],
    ownerScope?: FileOwnerScope,
  ) => Promise<unknown[]>;
  /** Get user-uploaded execute_code files by file IDs (from message.files in thread) */
  getUserCodeFiles?: (fileIds: string[], ownerScope: FileOwnerScope) => Promise<unknown[]>;
  getDeferredProvisionFiles?: (
    fileIds: string[],
    ownerScope: FileOwnerScope,
    resources?: {
      code?: boolean;
      search?: boolean;
      codeRouteKey?: string;
      searchNamespaces?: string[];
      hydrateProvisioned?: boolean;
    },
  ) => Promise<unknown[]>;
  /** Get messages for a conversation (supports select for field projection) */
  getMessages?: (
    filter: { conversationId: string },
    select?: string,
  ) => Promise<Array<{
    messageId: string;
    parentMessageId?: string;
    files?: Array<{ file_id: string }>;
  }> | null>;
  /** List skill summaries for catalog injection (paginated, omits body/frontmatter) */
  listSkillsByAccess?: TListSkillsByAccess;
  /** Load a single skill by name, constrained to an ACL-accessible ID set. */
  getSkillByName?: TGetSkillByName;
  /** Puts the plugins of an agent into its run. Asked only for an agent that has some. */
  addAgentPlugins?: AgentPlugins<
    NonNullable<InitializeAgentParams['accessibleSkillIds']>[number]
  >['addParts'];
  /**
   * Load accessible skills with `alwaysApply: true`, eagerly including
   * `body` so the priming pipeline can splice at turn start without a
   * per-skill round-trip. Cursor-paginated so the resolver can fill its
   * active-state budget even when early-sorted rows are inactive for
   * the current user.
   */
  listAlwaysApplySkills?: (params: {
    accessibleIds: import('mongoose').Types.ObjectId[];
    limit: number;
    cursor?: string | null;
  }) => Promise<{
    skills: Array<{
      _id: import('mongoose').Types.ObjectId;
      name: string;
      body: string;
      author: import('mongoose').Types.ObjectId;
      allowedTools?: string[];
      /** True for deployment-directory skills that are loaded in memory. */
      deployment?: boolean;
    }>;
    has_more?: boolean;
    after?: string | null;
  }>;
  /** Optional: provision a file to the code execution environment */
  provisionToCodeEnv?: TProvisionToCodeEnv;
  /** Optional: provision a file to the vector DB for file_search */
  provisionToVectorDB?: TProvisionToVectorDB;
  /** Optional: batch-check code env file liveness */
  checkSessionsAlive?: TCheckSessionsAlive;
  /** Optional: record the agent's namespace on legacy File Search embeddings confirmed there */
  adoptLegacySearchEmbeddings?: TAdoptLegacySearchEmbeddings;
  /** Optional: ask the vector store whether a file's chunks are in an entity's namespace */
  hasEntityEmbeddings?: THasEntityEmbeddings;
  /** Optional: load CODE_API_KEY once per request */
  loadCodeApiKey?: TLoadCodeApiKey;
  /** Optional: shared Code API upload registry, including the bounded HTTP 413 rejection cache. */
  uploadRegistry?: CodeApiUploadRegistry;
  /** Optional: persist file metadata updates after provisioning */
  updateFile?: (data: TFileUpdate) => Promise<unknown>;
  /** Resolves a role by name for the tool role-permission grants. Optional: when
   *  absent the role half of the web-search gate is not applied. */
  getRoleByName?: CheckAccessParams['getRoleByName'];
}

/**
 * Initializes an agent for use in requests.
 * Handles file processing, tool loading, provider configuration, and context token calculations.
 *
 * This function is exported from @librechat/api and replaces the CJS version from
 * api/server/services/Endpoints/agents/agent.js
 *
 * @param params - Initialization parameters
 * @param deps - Optional dependency injection for testing
 * @returns Promise resolving to initialized agent with tools and configuration
 * @throws Error if agent provider is not allowed or if required dependencies are missing
 */
export async function initializeAgent(
  params: InitializeAgentParams,
  db?: InitializeAgentDbMethods,
): Promise<InitializedAgent> {
  const {
    agent: suppliedAgent,
    loadTools,
    requestFiles = [],
    namedFileIds = [],
    authorizedRunFiles,
    conversationId,
    endpointOption,
    parentMessageId,
    requestBody,
    allowedProviders,
    isInitialAgent = false,
    useChatProjectContext,
    datedByTurn = false,
  } = params;
  const runtime =
    params.runtime ?? (params.req ? createRequestAgentExecutionContext(params.req) : null);
  if (runtime == null) {
    throw new Error('initializeAgent requires an explicit execution context');
  }
  const shouldUseChatProjectContext =
    useChatProjectContext ?? params.req?.chatProjectContextEnabled === true;
  assertToolOptionsWithinLimits(suppliedAgent.tool_options);
  const inputAgent = restoreAgentInferenceInput(suppliedAgent);
  /** The agent as it was saved, before anything below changes it. */
  const source = { ...inputAgent };
  /**
   * Under a schedule's grant an agent has only the tools its owner allowed. Narrowed here, at
   * the one list everything below reads: the loader, and the markers that set up code
   * execution and memory, so a tool the owner left out is not defined for the model at all.
   */
  const grantedTools =
    inputAgent.tools == null
      ? inputAgent.tools
      : narrowGrantedTools(params.req, inputAgent.id, inputAgent.tools);
  const a2aTools = resolveA2ATools(inputAgent, runtime.appConfig?.endpoints?.agents);
  const agent =
    shouldUseChatProjectContext || grantedTools !== inputAgent.tools || a2aTools != null
      ? { ...inputAgent, tools: a2aTools ?? grantedTools }
      : inputAgent;
  /**
   * Before anything appends to the instruction tail: the author's text is the
   * identity's starting point, and every configuration-derived addition below
   * accumulates onto it while request-scoped ones opt out.
   */
  captureConfiguredAdditionalInstructions(agent);
  /** An agent on a remote A2A server gets only the person's words. */
  const parts = await withAgentPlugins(
    a2aTools == null ? agent : { ...agent, plugins: undefined },
    params,
    { user: runtime.user, appConfig: runtime.appConfig, addParts: db?.addAgentPlugins },
  );
  /**
   * Skills are one item of a schedule's grant, and one item each of an event trigger's. Left
   * out, the agent runs without them: none is resolved, no catalog is injected and the skill
   * tool is not registered, so the model is not offered what it would only be refused.
   */
  const { accessibleSkillIds: usableSkillIds = [], pluginServers, skillStates } = parts;
  const granted = grantedSkillIds(params.req, inputAgent.id, usableSkillIds);
  const skillsGranted = granted == null;
  if (granted?.length === 0 && usableSkillIds.length > 0) {
    withholdSkills(params.req);
  }
  const accessibleSkillIds = granted ?? parts.accessibleSkillIds;
  /** Decided here from the agent being set up, so one agent's picks never reach another. */
  const selectedByAgent = hasSelectedSkills(agent);
  const { user, appConfig } = runtime;
  const requestFileOwnerId = user?.id;
  const requestFileOwnerScope: FileOwnerScope | undefined = requestFileOwnerId
    ? { userId: requestFileOwnerId, tenantId: user?.tenantId }
    : undefined;

  if (
    shouldUseChatProjectContext &&
    params.useProjectInstructions !== false &&
    callerMay(agent, 'instructions') &&
    runtime.chatProjectContext?.instructions.trim()
  ) {
    assertChatProjectInstructions({
      context: runtime.chatProjectContext,
      filters: appConfig?.filters,
    });
    const projectInstructions = formatChatProjectInstructions(runtime.chatProjectContext);
    /** An agent whose own tail already carries the project text keeps it once. */
    if (
      projectInstructions !== '' &&
      !agent.additional_instructions?.includes(projectInstructions)
    ) {
      recordConfiguredInstructions(agent, projectInstructions);
      contributeContext(agent, ContextPartKeys.project, projectInstructions);
    }
  }

  if (!db) {
    throw new Error('initializeAgent requires db methods to be passed');
  }

  /**
   * Computed up front, before the definition-content check below, because
   * that check needs it: a valid link means the stored inline `instructions`
   * is dead text — it is overwritten below with the resolved prompt, or with
   * `''` when the link can't resolve — so it is excluded from the scan
   * rather than inspected and then discarded.
   */
  const instructionsPromptLink = isValidInstructionsPromptLink(agent.instructionsPrompt)
    ? agent.instructionsPrompt
    : undefined;

  /**
   * Reject the stored agent definition before initialization performs usage
   * accounting, resource priming, tool/MCP loading, or provider setup. Inspect
   * definition fragments directly here: the raw agent may still contain
   * canonical file IDs that can only be validated after resource hydration.
   */
  let agentFragments: readonly TextContentFragment[] = [];
  let agentTraversalError: ContentTraversalLimitError | null = null;
  const agentDefinitionInput = (instructionsPromptLink
    ? { ...agent, instructions: undefined }
    : agent) as unknown as Parameters<typeof extractAgentContent>[0];
  try {
    agentFragments = extractAgentContent(agentDefinitionInput);
  } catch (error) {
    if (!isContentTraversalLimitError(error)) {
      throw error;
    }
    agentFragments = getContentTraversalFragments(error);
    agentTraversalError = error;
  }
  const agentDefinitionFinding = inspectContent(agentFragments, {
    filters: appConfig?.filters,
  });
  if (agentDefinitionFinding != null) {
    throw new ContentFilterError(agentDefinitionFinding);
  }
  if (
    agentTraversalError != null &&
    isContentTraversalProtected({
      error: agentTraversalError,
      filters: appConfig?.filters,
    })
  ) {
    throw agentTraversalError;
  }

  /**
   * Independent of every other step below (tool loading, resource priming,
   * provider setup), so it starts as soon as the definition-content check
   * above has passed — rather than waiting until the instructions block,
   * well below, is reached — but never before that check: a rejected agent
   * definition must never trigger an external prompt-service call. A valid
   * link with no resolver never calls out, matching the "no resolver"
   * fallback this same shape has always had.
   */
  const linkedInstructionsPromise =
    instructionsPromptLink && params.resolveLinkedInstructions
      ? params.resolveLinkedInstructions({
          link: instructionsPromptLink,
          signal: params.signal,
          filters: appConfig?.filters,
          config: appConfig?.endpoints?.agents?.linkedInstructions,
        })
      : undefined;
  /**
   * Started well before its result is needed at the instructions block below.
   * An abort (or any other rejection) that lands before that await must not
   * surface as an unhandled rejection; this no-op handler only silences that
   * warning — the promise itself, awaited later, still carries the real
   * outcome, rejection included.
   */
  linkedInstructionsPromise?.catch(() => {});

  /**
   * Heal legacy MCP tool keys ONCE, before anything reads them: model-facing
   * keys embed the normalized server name (cache keys, definition names,
   * runtime instance names), so an agent document persisted with raw-named
   * keys would neither load those tools nor have any of its per-tool
   * `tool_options` honored. Every downstream consumer — the tool loader, the
   * defer/programmatic classification, the background and intent passes —
   * reads `agent.tools` / `agent.tool_options` after this point.
   */
  const configRawServerNames = Object.keys(appConfig?.mcpConfig ?? {});
  const configNeedsNormalization = configRawServerNames.some(
    (name) => normalizeServerName(name) !== name,
  );
  /**
   * Rewriting legacy keys requires a COMPLETE collision audit: the normalized
   * form of an operator name may belong to a user-DB server, and healing into
   * that key would route the tool to the wrong server. The audit therefore
   * uses the full accessible set — fetched lazily, once, and ONLY when a
   * configured name actually needs normalization AND the caller has
   * delimiter-bearing keys to heal (a non-MCP agent never pays the lookup).
   * When the audit cannot complete (no dep, or a transient failure), healing
   * is SKIPPED entirely: un-healed raw keys still resolve through the
   * direct-first candidates, so skipping is safe while rewriting is not.
   */
  let healNamesPromise: Promise<readonly string[] | null> | undefined;
  const resolveHealNames = (): Promise<readonly string[] | null> => {
    if (!configNeedsNormalization) {
      return Promise.resolve(configRawServerNames);
    }
    if (db.getAccessibleMcpServerNames == null) {
      return Promise.resolve(null);
    }
    healNamesPromise ??= db
      .getAccessibleMcpServerNames(user?.id, user?.role)
      /** The merged registry read tolerates config-server init failures and
       *  can silently omit config-only servers; the snapshot-derived config
       *  names restore them so the audit stays genuinely complete. */
      .then((names): readonly string[] => [...new Set([...names, ...configRawServerNames])])
      .catch((error): null => {
        logger.warn(
          '[initializeAgent] Failed to resolve accessible MCP server names; skipping legacy-key healing (collision audit unavailable):',
          error,
        );
        return null;
      });
    return healNamesPromise;
  };
  const hasMCPKeyCandidates =
    (agent.tools ?? []).some(
      (tool) => typeof tool === 'string' && tool.includes(Constants.mcp_delimiter),
    ) || Object.keys(agent.tool_options ?? {}).some((key) => key.includes(Constants.mcp_delimiter));
  /**
   * The COMPLETE audit set actually resolved this initialization — from the
   * agent-key heal or the skill-prime heal — threaded to the tool loader so
   * its collision guards neither repeat the lookup nor mistake the
   * operator-only list for a complete audit.
   */
  let resolvedAuditNames: readonly string[] | undefined;
  if (hasMCPKeyCandidates) {
    const mcpHealNames = await resolveHealNames();
    if (mcpHealNames != null) {
      resolvedAuditNames = mcpHealNames;
      const healedKeys = normalizeAgentToolKeys({
        tools: agent.tools ?? undefined,
        toolOptions: agent.tool_options,
        rawServerNames: mcpHealNames,
      });
      agent.tools = healedKeys.tools;
      agent.tool_options = healedKeys.toolOptions;
    }
  }

  /**
   * An agent saved under another spelling of a folded endpoint name (`Ollama`) runs on the
   * endpoint the runtime serves (`ollama`). Folded once, before anything keys on it: the
   * `allowedProviders` check (served names, `normalizeEndpointReferences`), provider setup,
   * user key lookups and token configs all read the served name.
   */
  const servedProvider = normalizeEndpointName(agent.provider);
  if (servedProvider !== agent.provider) {
    agent.provider = servedProvider;
  }
  if (
    isAgentsEndpoint(endpointOption?.endpoint) &&
    a2aTools == null &&
    allowedProviders.size > 0 &&
    !allowedProviders.has(agent.provider)
  ) {
    throw new Error(
      `{ "type": "${ErrorTypes.INVALID_AGENT_PROVIDER}", "info": "${agent.provider}" }`,
    );
  }

  /**
   * Manual and always-apply skill resolution is read-only. Resolve and inspect
   * those exact model-bound skill bodies before file usage/resource priming or
   * tool loading, then reuse the results below when expanding allowed tools.
   */
  const hasSkillAccess = (accessibleSkillIds?.length ?? 0) > 0;
  /** Runtime-only callers (Chat Completions, Responses) carry the same body and retention config. */
  const temporaryTurn = isTemporaryTurn(
    params.req ?? {
      body: runtime.requestBody,
      config: runtime.appConfig,
      resolvedConversation: runtime.resolvedConversation,
    },
  );
  /** A temporary turn is offered no skill authoring, as it is offered no memory tools. */
  const skillAuthoringAvailable =
    skillsGranted && params.skillAuthoringAvailable === true && !temporaryTurn;
  let manualSkillPrimes: ResolvedManualSkill[] | undefined;
  let alwaysApplySkillPrimes: ResolvedAlwaysApplySkill[] | undefined;
  let extraAllowedToolNames: string[] = [];
  let perSkillExtras: Map<string, string[]> = new Map();
  const skillConfig = appConfig?.endpoints?.[EModelEndpoint.agents]?.skills;
  let resolvedSkillCatalog: ResolvedSkillCatalog | undefined;
  if (hasSkillAccess) {
    const [manualPrimesResult, alwaysApplyPrimesResult, catalogResult] = await Promise.all([
      params.manualSkills?.length && db.getSkillByName
        ? resolveManualSkills({
            names: params.manualSkills,
            getSkillByName: db.getSkillByName,
            accessibleSkillIds: accessibleSkillIds!,
            userId: user?.id,
            skillStates,
            defaultActiveOnShare: params.defaultActiveOnShare,
            selectedByAgent,
          })
        : Promise.resolve<ResolvedManualSkill[] | undefined>(undefined),
      db.listAlwaysApplySkills
        ? resolveAlwaysApplySkills({
            listAlwaysApplySkills: db.listAlwaysApplySkills,
            accessibleSkillIds: accessibleSkillIds!,
            userId: user?.id,
            skillStates,
            defaultActiveOnShare: params.defaultActiveOnShare,
            selectedByAgent,
          })
        : Promise.resolve<ResolvedAlwaysApplySkill[] | undefined>(undefined),
      hasActivePiiFields(appConfig?.filters?.skills?.pii, ['name', 'description'])
        ? resolveSkillCatalog({
            accessibleSkillIds: accessibleSkillIds!,
            listSkillsByAccess: db.listSkillsByAccess,
            userId: user?.id,
            skillStates,
            defaultActiveOnShare: params.defaultActiveOnShare,
            selectedByAgent,
            maxCatalogSkills: skillConfig?.maxCatalogSkills,
          })
        : Promise.resolve<ResolvedSkillCatalog | undefined>(undefined),
    ]);

    manualSkillPrimes = manualPrimesResult;
    alwaysApplySkillPrimes = alwaysApplyPrimesResult;
    resolvedSkillCatalog = catalogResult;

    const selectedPrimes = selectSkillPrimesForTurn({
      manualSkillPrimes: manualSkillPrimes ?? [],
      alwaysApplySkillPrimes: alwaysApplySkillPrimes ?? [],
    });
    if (selectedPrimes.alwaysApplyDedupedFromManual > 0) {
      logger.info(
        `[initializeAgent] Dropped ${selectedPrimes.alwaysApplyDedupedFromManual} always-apply prime(s) already present in the manual list; same-named skills prime only once per turn.`,
      );
    }
    if (selectedPrimes.alwaysApplyDropped > 0) {
      logger.warn(
        `[initializeAgent] Combined primes exceeds MAX_PRIMED_SKILLS_PER_TURN (${MAX_PRIMED_SKILLS_PER_TURN}); truncating ${selectedPrimes.alwaysApplyDropped} always-apply prime(s) so every initializer consumer sees the model-bound set.`,
      );
    }
    manualSkillPrimes = manualSkillPrimes == null ? undefined : selectedPrimes.manualSkillPrimes;
    alwaysApplySkillPrimes =
      alwaysApplySkillPrimes == null ? undefined : selectedPrimes.alwaysApplySkillPrimes;

    assertResolvedSkillContentAllowed(
      [
        ...(manualSkillPrimes ?? []),
        ...(alwaysApplySkillPrimes ?? []),
        ...(resolvedSkillCatalog?.listedSkills ?? []),
      ],
      appConfig?.filters,
    );
  }

  let currentFiles: Array<IMongoFile | TFile> | undefined;
  const baseToolNames = agent.tools ?? [];
  /**
   * Pre-resolve manually-invoked + always-apply skill primes so their
   * `allowed-tools` can be unioned into the agent's effective tool set
   * BEFORE project resource hydration and `loadTools` run. Project files
   * must follow this same effective set, otherwise a skill-added
   * `file_search` tool cannot see its eligible Project files.
   */
  if (hasSkillAccess) {
    /** Skill `allowed-tools` are legacy-heal candidates too: a raw MCP key
     * declared before the normalized-key convention would neither dedupe
     * against the healed agent tools nor match the normalized-keyed tool
     * map, silently dropping the skill-contributed tool. Same lazy audit
     * and skip-on-unavailable semantics as the agent-key heal. */
    const combinedPrimes = [...(manualSkillPrimes ?? []), ...(alwaysApplySkillPrimes ?? [])];
    const primesNeedHeal = combinedPrimes.some((prime) =>
      prime.allowedTools?.some((name) => name.includes(Constants.mcp_delimiter)),
    );
    const primeHealNames = primesNeedHeal ? await resolveHealNames() : null;
    if (primeHealNames != null) {
      resolvedAuditNames = primeHealNames;
    }
    const primesForUnion =
      primeHealNames != null
        ? combinedPrimes.map((prime) =>
            prime.allowedTools?.length
              ? {
                  ...prime,
                  allowedTools: normalizeAgentToolKeys({
                    tools: prime.allowedTools,
                    toolOptions: undefined,
                    rawServerNames: primeHealNames,
                  }).tools,
                }
              : prime,
          )
        : combinedPrimes;
    if (primesForUnion.length > 0) {
      const union = unionPrimeAllowedTools({
        primes: primesForUnion,
        agentToolNames: baseToolNames,
      });
      const skillMcpTools = union.extraToolNames.filter(
        (name) => name.includes(Constants.mcp_delimiter) && !isActionTool(name),
      );
      if (skillMcpTools.length === 0) {
        extraAllowedToolNames = union.extraToolNames;
      } else {
        const configs = user?.id
          ? await db.getAccessibleMCPServers?.(user.id, user.role)
          : undefined;
        const candidates = new Set(skillMcpTools);
        const allowed = new Set(filterDirectMcpToolAttachments(skillMcpTools, configs ?? {}));
        extraAllowedToolNames = union.extraToolNames.filter(
          (name) => !candidates.has(name) || allowed.has(name),
        );
      }
      perSkillExtras = union.perSkillExtras;
    }
  }

  /** Every tool of a plugin's server, found by search, unless the agent has some of them itself. */
  const pluginToolNames =
    agent.sdk_runtime != null || !pluginServers?.length
      ? []
      : narrowGrantedTools(
          params.req,
          agent.id,
          pluginServers
            .filter((server) => selectMCPServerTools(baseToolNames, server).length === 0)
            .map((server) => `${MCP_ALL_PLACEHOLDER_PREFIX}${server}`),
        );
  if (pluginToolNames.length > 0) {
    extraAllowedToolNames = [...extraAllowedToolNames, ...pluginToolNames];
    agent.tool_options = pluginToolNames.reduce(deferByDefault, agent.tool_options);
  }

  const rawEffectiveToolNames =
    extraAllowedToolNames.length > 0 ? [...baseToolNames, ...extraAllowedToolNames] : baseToolNames;
  const { allowed: effectiveToolNames, blocked: adminBlockedTools } = filterAdminTools(
    rawEffectiveToolNames,
    appConfig,
    agent.id,
  );
  const allowedBaseToolNames =
    adminBlockedTools.length > 0
      ? filterAdminTools(baseToolNames, appConfig).allowed
      : baseToolNames;
  // The primary preflight cannot see children or the tools contributed by selected skills.
  if (params.req && (!isInitialAgent || extraAllowedToolNames.length > 0)) {
    const prepare = readUpstreamSource(params.req, user)?.prepare;
    if (prepare) {
      await prepare(
        effectiveToolNames === baseToolNames ? agent : { ...agent, tools: effectiveToolNames },
      );
    }
  }
  const requestedToolNames = effectiveToolNames;
  const provider = agent.provider;
  agent.endpoint = provider;

  /** Settle the provider and its client options before any attachment is judged. The file
   * policy reads the endpoint's own name, but the route each attachment takes also depends on
   * the backing client and on the Responses API decision `getOptions` makes, and nothing
   * between here and tool loading feeds either. */
  const { getOptions, overrideProvider, customEndpointConfig } = getProviderConfig({
    provider,
    appConfig,
  });
  if (overrideProvider !== agent.provider) {
    agent.provider = overrideProvider;
  }
  const vision = resolveVision({
    appConfig,
    endpoint: provider,
    model: agent.model,
    customEndpointConfig,
    modelSpec: params.modelSpec,
    textOnly: agent.text_only,
  });

  const inference = resolveAgentInferenceParameters({
    parameters: {
      ...agent.model_parameters,
      ...(isInitialAgent === true ? endpointOption?.model_parameters : undefined),
    },
    ...getAgentInferencePolicy(provider, appConfig, customEndpointConfig),
    model: agent.model ?? '',
  });
  const { resendFiles, maxContextTokens, imageDetail, modelOptions } = extractLibreChatParams(
    inference.parameters,
  );
  const finalModelOptions = pinAgentModel(modelOptions, agent.model);

  /** A remote agent calls no model of ours, so a missing key for one must not stop it. */
  const options: InitializeResultBase =
    a2aTools != null
      ? { llmConfig: { model: agent.model ?? undefined } }
      : await getOptions({
          runtime: {
            appConfig,
            user,
            requestBody: runtime.requestBody,
          },
          endpoint: provider,
          model_parameters: finalModelOptions,
          inferenceParameters: inference.customParameters,
          db,
          signal: params.signal,
        });

  const llmConfig = options.llmConfig as Record<string, unknown>;
  const denied = removeDeniedProviderTools(
    appConfig?.endpoints?.[EModelEndpoint.agents]?.toolApproval,
    options,
  );
  if (denied > 0) {
    logger.info(
      `[initializeAgent] Left out ${denied} tool(s) of the provider that the rules for tools deny`,
    );
  }
  const webSearchDenied =
    hasProviderWebSearch(options.tools, llmConfig) &&
    !(await resolveWebSearchGrant({
      req: params.req,
      user,
      resolve: params.resolveWebSearchGrant,
      getRoleByName: db.getRoleByName,
    }));
  if (webSearchDenied) {
    stripWebSearchPlugin(llmConfig);
    logger.warn(
      '[initializeAgent] Provider-native web search was requested but blocked by WEB_SEARCH.USE. Restore the role grant explicitly; removing interface.webSearch does not reset stored permissions.',
    );
  }
  const tokensModel =
    agent.provider === EModelEndpoint.azureOpenAI ? agent.model : (llmConfig?.model as string);
  /** GPT-5+ configs move `maxTokens` into `modelKwargs` (see `getOpenAILLMConfig`) */
  const modelKwargs = llmConfig?.modelKwargs as
    | { max_output_tokens?: number; max_completion_tokens?: number }
    | undefined;
  const useResponsesApi = llmConfig?.useResponsesApi === true;
  const maxOutputTokens = optionalChainWithEmptyCheck(
    llmConfig?.maxOutputTokens as number | undefined,
    llmConfig?.maxTokens as number | undefined,
    useResponsesApi ? modelKwargs?.max_output_tokens : modelKwargs?.max_completion_tokens,
    useResponsesApi ? modelKwargs?.max_completion_tokens : modelKwargs?.max_output_tokens,
    0,
  );
  const modelContextTokens = getModelMaxTokens(
    tokensModel ?? '',
    providerEndpointMap[overrideProvider as keyof typeof providerEndpointMap],
    options.endpointTokenConfig,
  );
  const agentMaxContextTokens = optionalChainWithEmptyCheck(
    maxContextTokens,
    modelContextTokens,
    DEFAULT_MAX_CONTEXT_TOKENS,
  );

  if (
    agent.endpoint === EModelEndpoint.azureOpenAI &&
    (llmConfig?.azureOpenAIApiInstanceName as string | undefined) == null
  ) {
    agent.provider = Providers.OPENAI;
  }

  if (options.provider != null) {
    agent.provider = options.provider;
  }

  const deliveryRouting = resolveTurnDeliveryRouting({
    agent: {
      provider: agent.provider,
      endpoint: agent.endpoint,
      model_parameters: {
        useResponsesApi:
          typeof llmConfig.useResponsesApi === 'boolean' ? llmConfig.useResponsesApi : undefined,
      },
    },
    config: appConfig,
  });

  /** Resolve the per-agent Code API route before resource/tool priming. A
   * stateful agent must perform freshness checks and recovery uploads against
   * the same isolated deployment its eventual `/exec` request will use. */
  const agentRequestsCodeExec = (agent.tools ?? []).includes(Tools.execute_code);
  const configuredCodeEnvironments =
    appConfig?.endpoints?.[EModelEndpoint.agents]?.statefulCodeSessions?.environments;
  const {
    attachedEnvironmentOptOut,
    codeEnvAvailable: effectiveCodeEnvAvailable,
    statefulSessions: effectiveStatefulSessions,
    statefulCodeEnvironment,
    context: codeExecutionContext,
  } = resolveAgentCodeExecution({
    agent,
    requestBody,
    conversation: runtime.resolvedConversation,
    codeExecutionAvailable: params.codeEnvAvailable === true,
    statefulSessionsAvailable: params.statefulSessionsAvailable === true,
    allowedStatefulCodeEnvironments: resolveAllowedStatefulCodeEnvironments(
      params.allowedStatefulCodeEnvironments ??
        appConfig?.endpoints?.[EModelEndpoint.agents]?.statefulCodeSessions?.allowedEnvironments,
    ),
    allowEnvironmentSelection:
      appConfig?.endpoints?.agents?.statefulCodeSessions?.allowEnvironmentSelection,
    inheritedEnvironments: runtime.codeWorkspaceInheritance,
    environments: configuredCodeEnvironments,
    implicitStatefulRouteAvailable: isImplicitStatefulCodeRouteAvailable(
      process.env.CODE_ENVIRONMENT_DECISION_VERSION,
      process.env.LIBRECHAT_CODE_BASEURL_STATEFUL,
    ),
    userId: requestFileOwnerId,
    conversationId,
  });
  const attachedWorkspaceTools =
    effectiveCodeEnvAvailable && codeExecutionContext.environmentType === 'attached';
  /* A file the conversation leaves out stays out however it would arrive: named again by the
   * request (a regenerated turn re-sends its message's files), collected from the thread, or
   * listed on the conversation. An isolated execution reads no parent history, so it has no
   * list to apply. The conversation the request already loaded answers without a query. */
  let excludedFileIds: string[] = [];
  if (authorizedRunFiles === undefined && conversationId != null) {
    excludedFileIds =
      readResolvedExcludedFiles(runtime, conversationId) ??
      (await db.getConvoExcludedFiles?.(conversationId, requestFileOwnerId)) ??
      [];
  }
  const leftOut = new Set(excludedFileIds);
  const sentRequestFiles =
    leftOut.size === 0 ? requestFiles : requestFiles.filter((file) => !leftOut.has(file.file_id));
  const requestFileIds = [
    ...new Set(
      sentRequestFiles
        .map((file) => file.file_id)
        .filter((fileId): fileId is string => typeof fileId === 'string' && fileId.length > 0),
    ),
  ];
  const toolFileIds: string[] = [];
  /** Earlier-turn attachments still awaiting provisioning; provisioning input only. */
  let deferredProvisionFiles: IMongoFile[] = [];
  let deferredProvisionFileIds: string[] = [];

  /** Build the role-gated resource set from the agent and its effective skills. */
  const rawResourceToolNames = [...(agent.tools ?? [])];
  /* A skill's allowed-tools can contribute file_search or execute_code that the agent
   * itself does not list. Eligibility has to reflect the effective tool set, or invoking
   * the skill's tool searches or runs code with nothing provisioned. The primes are
   * resolved above, so this needs no reordering, and the MCP name heal applied to the
   * union later never rewrites these plain resource names. */
  for (const prime of [...(manualSkillPrimes ?? []), ...(alwaysApplySkillPrimes ?? [])]) {
    for (const tool of prime.allowedTools ?? []) {
      rawResourceToolNames.push(tool);
    }
  }
  const resourceToolNames = filterAdminTools(rawResourceToolNames, appConfig).allowed;
  const toolResourceSet = resolveResendToolResources({
    tools: resourceToolNames,
    codeEnvAvailable: params.codeEnvAvailable === true && !attachedEnvironmentOptOut,
    fileSearchAvailable: params.fileSearchAvailable,
  });

  /**
   * Load conversation files for ALL agents, not just the initial agent.
   * This enables handoff agents to access files that were uploaded earlier
   * in the conversation. Without this, file_search and execute_code tools
   * on handoff agents would fail to find previously attached files.
   */
  /* `resendFiles` governs whether earlier attachments are sent to the model again, so
   * it gates the delivery queries below. Deferred provisioning candidates are already
   * excluded from delivery, and a sandbox or search call still needs its inputs, so
   * that lookup runs whichever way the setting is configured. */
  const wantsCodeFiles = toolResourceSet.has(EToolResources.execute_code);
  const wantsSearchFiles = toolResourceSet.has(EToolResources.file_search);
  const fileConsumers: TurnFileConsumers = {
    executeCode: wantsCodeFiles,
    fileSearch: wantsSearchFiles,
  };
  const wantsProvisioning = wantsCodeFiles || wantsSearchFiles;
  const wantsImageEdit =
    hasImageEditResourceTool(resourceToolNames) && !sentRequestFiles.some(isEditableImageFile);
  let conversationImageFileIds: string[] = [];
  let conversationImageFiles: IMongoFile[] = [];

  if (
    authorizedRunFiles === undefined &&
    conversationId != null &&
    (resendFiles || wantsProvisioning || wantsImageEdit)
  ) {
    const getThreadMessages = db.getMessages;
    /** Falsy anchors cannot match a parent chain, so they get no walk. */
    const threadAnchor =
      parentMessageId && parentMessageId !== Constants.NO_PARENT ? parentMessageId : null;
    /* A turn sent at the root has no history at all. The conversation's file refs then
     * belong to sibling roots (an edited first message, or one retried without its files),
     * so a root turn takes none of them, unlike a continuation that names no anchor. */
    const isRootTurn = parentMessageId === Constants.NO_PARENT;
    /* Provisioning and image-edit fallback both follow the active branch when anchored so
     * sibling branches do not leak files into the turn. */
    const followsThread =
      (wantsProvisioning || wantsImageEdit) && threadAnchor != null && getThreadMessages != null;
    /* What the turn has read of this branch already. A file that a tool adds to an earlier
     * message meanwhile matters only to code execution and image edits, which read it again. */
    const branch =
      followsThread && !wantsCodeFiles && !wantsImageEdit
        ? readBranchFiles(params.req, conversationId, threadAnchor)
        : undefined;
    const needsThreadWalk = followsThread && branch == null;

    /**
     * The conversation's file refs and the thread walk share no inputs, so they resolve
     * together. Both gate the model call, and this runs on every turn — each serialized
     * round trip here is time-to-first-token the user waits through.
     *
     * Thread walk selects only the fields traversal needs. Both `files` (user uploads)
     * and `attachments` (code-execution outputs from `processCodeOutput`) carry the
     * `file_id` refs the next turn must prime — selecting only `files` silently drops
     * every code-output ref.
     */
    const [convoFileIds, threadMessages] = await Promise.all([
      isRootTurn
        ? []
        : (readResolvedConversationFiles(runtime, conversationId) ??
          db.getConvoFiles(conversationId, requestFileOwnerId)),
      needsThreadWalk && getThreadMessages
        ? getThreadMessages(
            { conversationId, ...(requestFileOwnerId && { user: requestFileOwnerId }) },
            'messageId parentMessageId files attachments',
          )
        : null,
    ]);
    const included = (ids: string[]): string[] =>
      leftOut.size === 0 ? ids : ids.filter((fileId) => !leftOut.has(fileId));
    const named = included(namedFileIds);
    const withNamed = (ids: string[]): string[] =>
      named.length === 0 ? ids : [...new Set([...ids, ...named])];
    const fileIds = withNamed(included(convoFileIds ?? []));

    /** Walk the parent chain and collect file_ids referenced by
     *  any message in the thread (`messages.files[].file_id` +
     *  `messages.attachments[].file_id`). Used as the primary
     *  anchor for both `getCodeGeneratedFiles` and
     *  `getUserCodeFiles` — message ids no longer needed at
     *  this layer. */
    const threadFileIds =
      branch != null || (threadMessages && threadMessages.length > 0) || named.length > 0
        ? withNamed(
            included([
              ...(branch?.ids ?? getThreadData(threadMessages ?? [], threadAnchor).fileIds),
            ]),
          )
        : undefined;

    /* Linear continuation APIs supply no anchor: the Responses API always continues via
     * `previous_response_id`, and chat completions may send `conversation_id` alone. There
     * is no branch to walk in either case, so the conversation's own file refs are both the
     * correct scope and the only one available. Without this the deferred lookup never runs
     * there, and a later code or search call executes without the attachment.
     *
     * An anchored walk keeps its own result even when empty. Widening a branch that
     * references no files to the whole conversation would provision a sibling branch's
     * attachments, sending files this branch never mentioned to the Code API or RAG. */
    const provisionFileIds = threadAnchor == null ? fileIds : (threadFileIds ?? []);
    /* Conversation.files can omit a previous turn's embedded upload. Follow the same
     * parent chain for provisioned tool files so search restores it without loading a
     * sibling branch; unanchored continuations retain the conversation-level list. */
    const replayToolFileIds =
      wantsProvisioning && threadAnchor != null && getThreadMessages != null
        ? (threadFileIds ?? [])
        : fileIds;
    /* Their records too, if only File Search uses them: the rows the first and the last read
     * below would give. */
    const records =
      resendFiles && toolResourceSet.size === 1 && named.length === 0
        ? branch?.records?.filter(
            ({ file_id, context }) =>
              replayToolFileIds.includes(file_id) &&
              context !== FileContext.execute_code &&
              context !== FileContext.execute_code_snapshot,
          )
        : undefined;
    const allIndexed = records?.every(
      (file) => file.embedded === true && file.context !== FileContext.agents,
    );
    if (wantsImageEdit && requestFileOwnerScope) {
      conversationImageFileIds = provisionFileIds;
    }

    /**
     * Retrieve execute_code files filtered to the current thread.
     * This includes both code-generated files and user-uploaded execute_code files.
     *
     * Code-generated and user-uploaded execute_code files share the same primary anchor:
     * file_ids referenced by messages in the current thread. The two queries differ only
     * by `context` (`execute_code` for generated outputs, others for uploads). Anchoring
     * both on `threadFileIds` reaches files regardless of which sibling first generated
     * them — see `getCodeGeneratedFiles` for the branched-conversation rationale.
     */
    /* Attachments accepted on an earlier turn whose tool never ran are absent from the
     * three queries below, since those match only files that already carry the result
     * of provisioning. Fetched alongside them, not after: it is independent of all
     * three, and this runs on the agent initialization path. */
    const [toolFiles, codeGeneratedFiles, userCodeFiles, deferredFiles] = await Promise.all([
      resendFiles && requestFileOwnerScope
        ? (records?.filter((file) => file.embedded === true) ??
          (db.getToolFilesByIds(
            replayToolFileIds,
            toolResourceSet,
            requestFileOwnerScope,
          ) as Promise<IMongoFile[]>))
        : ([] as IMongoFile[]),
      resendFiles && wantsCodeFiles && db.getCodeGeneratedFiles && requestFileOwnerScope
        ? (db.getCodeGeneratedFiles(
            conversationId,
            threadFileIds,
            requestFileOwnerScope,
          ) as Promise<IMongoFile[]>)
        : ([] as IMongoFile[]),
      resendFiles &&
      wantsCodeFiles &&
      db.getUserCodeFiles &&
      requestFileOwnerScope &&
      threadFileIds &&
      threadFileIds.length > 0
        ? (db.getUserCodeFiles(threadFileIds, requestFileOwnerScope) as Promise<IMongoFile[]>)
        : ([] as IMongoFile[]),
      wantsProvisioning &&
      allIndexed !== true &&
      db.getDeferredProvisionFiles &&
      requestFileOwnerScope &&
      provisionFileIds.length > 0
        ? (db.getDeferredProvisionFiles(provisionFileIds, requestFileOwnerScope, {
            code: wantsCodeFiles,
            search: wantsSearchFiles,
            codeRouteKey:
              codeExecutionContext.executionRouteKey ?? codeExecutionContext.executionProfile,
            /* Both namespaces an attachment can be embedded under this turn: this agent's,
             * for its own resource files, and the user's for everything else. */
            searchNamespaces: [agent.id, requestFileOwnerId].filter(
              (id): id is string => typeof id === 'string',
            ),
            /* With resendFiles on, getToolFilesByIds already loads provisioned files and
             * both priming and the staleness probe see them. Off, this query is the only
             * one that runs, for search as well as for code. */
            hydrateProvisioned: !resendFiles,
          }) as Promise<IMongoFile[]>)
        : ([] as IMongoFile[]),
    ]);

    /* Ids only: these are hydrated with the request's own files below so the same
     * content policy applies before their bytes can reach the Code API or RAG. They
     * are kept out of the delivery set, not out of inspection. */
    deferredProvisionFileIds = deferredFiles
      .map((file) => file.file_id)
      .filter((fileId): fileId is string => typeof fileId === 'string');

    const allToolFiles = toolFiles.concat(codeGeneratedFiles, userCodeFiles);
    const snapshotFileIds = new Set(requestFileIds);
    for (const file of allToolFiles) {
      if (typeof file.file_id !== 'string' || snapshotFileIds.has(file.file_id)) {
        continue;
      }
      snapshotFileIds.add(file.file_id);
      toolFileIds.push(file.file_id);
    }
  }

  /**
   * Hydrate the complete candidate set through one owner-scoped, read-only
   * query. Some discovery queries intentionally omit file text; this snapshot
   * includes the content fields needed by policy checks. `updateFilesUsage`
   * both mutates usage and returns hydrated rows, so it cannot be the hydrator:
   * keep this exact snapshot authoritative for inspection, priming, and the
   * later usage update to avoid a post-inspection re-read.
   */
  const snapshotFileIds = [
    ...new Set([
      ...requestFileIds,
      ...toolFileIds,
      ...deferredProvisionFileIds,
      ...conversationImageFileIds,
    ]),
  ];
  let requestUsageFiles: IMongoFile[] = [];
  let toolUsageFiles: IMongoFile[] = [];
  if (authorizedRunFiles === undefined && requestFileOwnerScope && snapshotFileIds.length > 0) {
    const hydratedFiles =
      ((await db.getFiles(
        {
          file_id: { $in: snapshotFileIds },
          user: requestFileOwnerScope.userId,
          ...(requestFileOwnerScope.tenantId != null && {
            tenantId: requestFileOwnerScope.tenantId,
          }),
        },
        {},
        {},
      )) as IMongoFile[] | null) ?? [];
    const hydratedFilesById = new Map(
      hydratedFiles
        .filter((file) => snapshotFileIds.includes(file.file_id) && !isFileDeleting(file))
        .map((file) => [file.file_id, file]),
    );
    requestUsageFiles = requestFileIds
      .map((fileId) => hydratedFilesById.get(fileId))
      .filter((file): file is IMongoFile => file != null);
    toolUsageFiles = toolFileIds
      .map((fileId) => hydratedFilesById.get(fileId))
      .filter((file): file is IMongoFile => file != null);
    deferredProvisionFiles = deferredProvisionFileIds
      .map((fileId) => hydratedFilesById.get(fileId))
      .filter((file): file is IMongoFile => file != null);
    conversationImageFiles = conversationImageFileIds
      .map((fileId) => hydratedFilesById.get(fileId))
      .filter(
        (file): file is IMongoFile =>
          isEditableImageFile(file) && file.context !== FileContext.viewed_image,
      );
  }
  if (authorizedRunFiles !== undefined) {
    for (const file of authorizedRunFiles) {
      if (
        file.user !== requestFileOwnerId ||
        (file.tenantId ?? null) !== (user?.tenantId ?? null)
      ) {
        throw new Error('Run file inputs do not match the authenticated owner');
      }
    }
    currentFiles = authorizedRunFiles.map((file) => structuredClone(file));
  } else if (sentRequestFiles.length > 0 || toolFileIds.length > 0) {
    currentFiles = requestUsageFiles.concat(toolUsageFiles);
  }
  const unextractedCodeSpreadsheets = new Set<string>(
    (currentFiles ?? [])
      .filter(
        (file) =>
          file.llmDeliveryPath === 'none' &&
          !hasModelReadableText(file) &&
          hasInferredLLMDeliveryPath(file) &&
          isSpreadsheetMimeType(file.metadata?.routingMimeType ?? file.type ?? ''),
      )
      .map((file) => file.file_id),
  );
  if (currentFiles?.length) {
    currentFiles = applyTurnDelivery(currentFiles, {
      routing: deliveryRouting,
      consumers: fileConsumers,
    });
  }
  const excludedCodeFileIds = new Set<string>();
  let codeSnapshotMounts: Map<string, string> | undefined;
  if (wantsCodeFiles) {
    const membership = new Map<EToolResources, ReadonlySet<string>>([
      [EToolResources.execute_code, new Set(agent.tool_resources?.execute_code?.file_ids)],
      [EToolResources.file_search, new Set(agent.tool_resources?.file_search?.file_ids)],
    ]);
    const candidates = [...(currentFiles ?? []), ...deferredProvisionFiles].filter((file) =>
      allowsFileResource(file, EToolResources.execute_code, membership),
    );
    const privateIds = new Set(
      Object.values(agent.tool_resources ?? {}).flatMap((resource) => resource?.file_ids ?? []),
    );
    const selected = new Set(
      selectCodeFileGenerations(
        candidates,
        privateIds,
        codeExecutionContext.executionRouteKey ?? codeExecutionContext.executionProfile,
      ).files.flatMap((file) => (file ? [file.file_id] : [])),
    );
    for (const file of candidates)
      if (!selected.has(file.file_id)) excludedCodeFileIds.add(file.file_id);
    codeSnapshotMounts = planCodeSnapshotMounts(
      candidates.filter((file) => selected.has(file.file_id)),
      privateIds,
      codeExecutionContext.executionRouteKey ?? codeExecutionContext.executionProfile,
    );
    const needed = (file: IMongoFile | TFile): boolean =>
      !excludedCodeFileIds.has(file.file_id) ||
      isModelBoundAttachmentFile(file) ||
      (wantsSearchFiles && allowsFileResource(file, EToolResources.file_search, membership));
    currentFiles = currentFiles?.filter(needed);
    deferredProvisionFiles = deferredProvisionFiles.filter(needed);
  }

  let endpointFileType: EModelEndpoint | undefined;
  if (!paramEndpoints.has(agent.endpoint ?? '')) {
    endpointFileType = EModelEndpoint.custom;
  }
  if ((currentFiles && currentFiles.length) || deferredProvisionFiles.length > 0) {
    const endpointType = endpointFileType;

    currentFiles = filterFilesByEndpointRuntimeConfig(appConfig, {
      files: currentFiles,
      endpoint: agent.endpoint ?? '',
      endpointType,
      skipTotalSizeLimit: true,
      preserveTextSources: true,
    });
    const requestUsageFileIds = new Set(
      (authorizedRunFiles ?? requestUsageFiles).map((file) => file.file_id),
    );
    assertAgentAttachmentLimits({
      attachments: currentFiles.filter(
        (file) => requestUsageFileIds.has(file.file_id) && isModelBoundAttachmentFile(file),
      ),
      fileConfig: appConfig?.fileConfig,
      endpoint: agent.endpoint ?? '',
      endpointType,
    });

    currentFiles = admitCurrentFileBudget(
      currentFiles,
      deliveryRouting.endpointConfig.totalSizeLimit,
    );

    /* The same endpoint configuration governs both paths. A file this endpoint refuses
     * by size, MIME type, or a files-disabled setting must not reach the Code API or
     * RAG through provisioning just because it left the delivery set. */
    if (deferredProvisionFiles.length > 0) {
      const { committed, pending } = partitionCommittedFiles(deferredProvisionFiles, currentFiles);
      /* Current admission is final. Charge only new deferred identities against its
       * remainder, regardless of their order relative to overlapping current files. */
      deferredProvisionFiles = committed.concat(
        filterFilesByEndpointRuntimeConfig(appConfig, {
          files: pending,
          endpoint: agent.endpoint ?? '',
          endpointType,
          consumedBytes: sumUniqueBytes(currentFiles),
        }) as IMongoFile[],
      );
    }
  }

  assertModelBoundContent({
    filters: appConfig?.filters,
    files: currentFiles,
  });

  /* Provisioning candidates are inspected under the same policy before their bytes can
   * be sent to the Code API or RAG. A violator is dropped rather than failing the turn:
   * these were not attached by this request, and before deferred hydration existed they
   * were simply absent, so refusing the conversation over a historical record would be
   * a harsher outcome than the one this change replaced. */
  if (deferredProvisionFiles.length > 0) {
    deferredProvisionFiles = deferredProvisionFiles.filter((file) => {
      try {
        assertModelBoundContent({ filters: appConfig?.filters, files: [file] });
        return true;
      } catch (error) {
        logger.warn(
          `[initializeAgent] Skipping provisioning for "${file.filename}" (${file.file_id}): content policy`,
          getSafeErrorMetadata(error),
        );
        return false;
      }
    });
  }

  const requestFileSet = new Set(
    (authorizedRunFiles ?? sentRequestFiles).map((file) => file.file_id),
  );
  const hasCurrentRequestImage = (currentFiles ?? []).some(
    (file) => requestFileSet.has(file.file_id) && isEditableImageFile(file),
  );
  if (hasCurrentRequestImage) {
    conversationImageFiles = [];
  }

  const canUseProjectFileSearch =
    shouldUseChatProjectContext &&
    runtime.chatProjectContext != null &&
    effectiveToolNames.includes(Tools.file_search) &&
    params.fileSearchAvailable !== false &&
    (appConfig?.endpoints?.[EModelEndpoint.agents]?.capabilities ?? []).includes(
      AgentCapabilities.file_search,
    );
  let projectRuntimeFiles: TFile[] = [];
  if (canUseProjectFileSearch && runtime.chatProjectContext != null && requestFileOwnerScope) {
    runtime.chatProjectContextResourcesPromise ??=
      params.req?.chatProjectContextResourcesPromise ??
      hydrateChatProjectContextResources(runtime.chatProjectContext, {
        tenantId: requestFileOwnerScope.tenantId,
        getProjectFiles: db.getProjectFiles,
      });
    if (params.req) {
      params.req.chatProjectContextResourcesPromise = runtime.chatProjectContextResourcesPromise;
    }
    runtime.chatProjectContext = await runtime.chatProjectContextResourcesPromise;
    if (params.req) {
      params.req.chatProjectContext = runtime.chatProjectContext;
    }
    runtime.chatProjectFilesPromise ??=
      params.req?.chatProjectFilesPromise ??
      resolveRuntimeProjectFiles({
        context: runtime.chatProjectContext,
        getProjectFiles: db.getProjectFiles,
        scope: requestFileOwnerScope,
        filters: appConfig?.filters,
      });
    if (params.req) {
      params.req.chatProjectFilesPromise = runtime.chatProjectFilesPromise;
    }
    projectRuntimeFiles = await runtime.chatProjectFilesPromise;
    runtime.chatProjectFiles = projectRuntimeFiles;
    if (params.req) {
      params.req.chatProjectFiles = projectRuntimeFiles;
    }
  }

  /**
   * Usage accounting is the first file mutation. It runs only after every
   * hydrated file in the exact snapshot above has passed endpoint filtering
   * and current content policy checks. Keep both batches awaited and separate
   * so a failed request batch never starts historical accounting or priming.
   */
  if (requestFileOwnerScope && requestUsageFiles.length > 0) {
    await db.recordFilesUsage(requestUsageFiles, requestFileOwnerScope);
  }
  if (requestFileOwnerScope && toolUsageFiles.length > 0) {
    await db.recordFilesUsage(toolUsageFiles, requestFileOwnerScope);
  }

  let runtimeToolResources = agent.tool_resources;
  if (attachedEnvironmentOptOut && runtimeToolResources != null) {
    runtimeToolResources = { ...runtimeToolResources };
    delete runtimeToolResources[EToolResources.execute_code];
  }
  const screenHistoricalFiles = (
    files: TFile[],
    committedFiles: Array<{ file_id?: string; bytes: number }>,
    label: string,
  ): TFile[] => {
    const { committed, pending } = partitionCommittedFiles(files, committedFiles);
    const withinPolicy = filterFilesByEndpointRuntimeConfig(appConfig, {
      files: pending as unknown as IMongoFile[],
      endpoint: agent.endpoint ?? '',
      endpointType: endpointFileType,
      consumedBytes: sumUniqueBytes(committedFiles),
    }) as unknown as TFile[];

    /* Dropped rather than fatal, matching deferred candidates: these were not attached
     * by this request, so refusing the conversation over a historical record would be
     * harsher than leaving it out. */
    return committed.concat(withinPolicy).filter((file) => {
      try {
        assertModelBoundContent({
          filters: appConfig?.filters,
          files: [file] as unknown as IMongoFile[],
        });
        return true;
      } catch (error) {
        logger.warn(
          `[initializeAgent] Skipping ${label} "${file.filename}" (${file.file_id}): content policy`,
          getSafeErrorMetadata(error),
        );
        return false;
      }
    });
  };
  let admittedPersistentFiles: TFile[] = [];
  let admittedConversationImages: TFile[] = [];
  const {
    attachments: primedAttachments,
    requestAttachments: primedRequestAttachments,
    agentContextAttachments: primedAgentContextAttachments,
    tool_resources,
    provisionState: primedProvisionState,
    warnings: provisionWarnings,
  } = await primeResources({
    req: params.req,
    principal: user,
    getFiles: db.getFiles as never,
    filterFiles: db.filterFilesByAgentAccess,
    appConfig,
    agentId: agent.id,
    attachments: currentFiles
      ? (Promise.resolve(currentFiles) as unknown as Promise<TFile[]>)
      : undefined,
    tool_resources: runtimeToolResources,
    requestFileSet,
    enabledToolResources: toolResourceSet,
    checkSessionsAlive: db.checkSessionsAlive,
    loadCodeApiKey: db.loadCodeApiKey,
    uploadRegistry: db.uploadRegistry,
    adoptLegacySearchEmbeddings: db.adoptLegacySearchEmbeddings,
    hasEntityEmbeddings: db.hasEntityEmbeddings,
    provisionCandidates: deferredProvisionFiles as unknown as TFile[],
    conversationImageFiles:
      conversationImageFiles.length > 0
        ? (conversationImageFiles as unknown as TFile[])
        : undefined,
    excludedCodeFileIds,
    codeSnapshotMounts,
    codeRouteKey: codeExecutionContext.executionRouteKey ?? codeExecutionContext.executionProfile,
    codeBaseUrl: codeExecutionContext.baseUrl,
    codeExecutionProfile: codeExecutionContext.executionProfile,
    codeBridgeWorkerId: codeExecutionContext.bridgeWorkerId,
    screenPersistentFiles: (files) => {
      /* Persistent agent files are read inside primeResources, so they miss both checks
       * the caller already applied to this turn's other files. They face the same
       * endpoint policy under the remainder of the one total-size allowance the current
       * and deferred sets have already drawn on, and the same content policy, which can
       * have changed since the file was attached. */
      admittedPersistentFiles = screenHistoricalFiles(
        files,
        [...(currentFiles ?? []), ...deferredProvisionFiles],
        'persistent agent file',
      );
      return admittedPersistentFiles;
    },
    screenConversationImageFiles: (files) => {
      /* Fallback conversation images run only when no image is already primed, and spend
       * the remainder of the same total-size allowance after current, deferred, and
       * persistent agent files so these sets cannot spend the limit twice. */
      admittedConversationImages = screenHistoricalFiles(
        files,
        [...(currentFiles ?? []), ...deferredProvisionFiles, ...admittedPersistentFiles],
        'conversation image',
      );
      return admittedConversationImages;
    },
  });
  if (projectRuntimeFiles.length > 0) {
    /* Project repairs join after priming, but spend the same allowance as the files
     * already admitted above. Reuse their snapshots without charging overlaps twice. */
    const committedFiles = [
      ...(currentFiles ?? []),
      ...deferredProvisionFiles,
      ...admittedPersistentFiles,
      ...admittedConversationImages,
    ];
    const { committed, pending } = partitionCommittedFiles(projectRuntimeFiles, committedFiles);
    projectRuntimeFiles = committed.concat(
      filterFilesByEndpointRuntimeConfig(appConfig, {
        files: pending,
        endpoint: agent.endpoint ?? '',
        endpointType: endpointFileType,
        consumedBytes: sumUniqueBytes(committedFiles),
      }),
    );
  }
  const projectResources = addProjectFilesToFileSearch(
    tool_resources,
    projectRuntimeFiles,
    effectiveToolNames,
    appConfig,
    params.fileSearchAvailable,
    primedProvisionState,
  );
  runtimeToolResources = projectResources.resources;
  const provisionState = projectResources.provisionState;
  const dropFileSearchResources = (): void => {
    if (runtimeToolResources?.[EToolResources.file_search] == null) {
      return;
    }
    const { [EToolResources.file_search]: _fileSearch, ...remaining } = runtimeToolResources;
    runtimeToolResources = Object.keys(remaining).length > 0 ? remaining : undefined;
  };
  if (params.fileSearchAvailable === false || !effectiveToolNames.includes(Tools.file_search)) {
    dropFileSearchResources();
  }
  /**
   * `loadTools` failures take two forms:
   *   1. The wrapper throws — rare; only when something around the
   *      try/catch in `createToolLoader` itself fails.
   *   2. The wrapper returns `undefined` — the typical CJS path for errors
   *      that remain soft-failures. Runtime loaders rethrow invariant
   *      failures such as an explicitly configured MCP tool set resolving
   *      to zero, but preserve the legacy `undefined` result for unrelated
   *      failures. Without explicit handling, the empty
   *      fallback object below would silently drop the agent's baseline
   *      tools for the turn (not just the skill-added extras).
   *
   * If a skill-contributed `allowed-tools` entry is the culprit, retry
   * with just `agent.tools` so the agent's own tools still load (the
   * dropped-tools debug log below picks up which extras vanished). If
   * the retry-without-extras also fails, propagate / fall through with
   * the empty fallback — the agent's own tools are the problem.
   */
  const prefetchRepositoryInstructions = createRepositoryInstructionPrefetch();
  const callLoadTools = async (tools: string[]) =>
    loadTools?.({
      provider,
      agentId: agent.id,
      // Under a schedule's grant, only the MCP tools its owner allowed are loaded at all.
      tools: narrowGrantedTools(params.req, agent.id, tools),
      actions: agent.actions,
      model: agent.model,
      tool_options: agent.tool_options,
      secret_tools: agent.secret_tools,
      tool_resources: runtimeToolResources,
      repositoryInstructions: agent.repositoryInstructions,
      prefetchRepositoryInstructions,
      requestBody,
      codeExecutionContext,
      attachedEnvironmentOptOut,
      accessibleMcpServerNames: resolvedAuditNames,
    });

  let loadToolsResult;
  const initialFailedSilently = (result: unknown) =>
    result == null && extraAllowedToolNames.length > 0;
  try {
    loadToolsResult = await callLoadTools(requestedToolNames);
  } catch (err) {
    if (
      isFatalAgentInitializationError(err, {
        signal: params.signal,
        allowExpectedMCPFallback: true,
      })
    ) {
      throw err;
    }
    if (extraAllowedToolNames.length > 0) {
      logger.warn(
        `[allowedTools] loadTools threw with ${extraAllowedToolNames.length} added tool(s); retrying without them`,
        { errorName: err instanceof Error ? err.name : 'UnknownError' },
      );
      if (!allowedBaseToolNames.includes(Tools.file_search)) {
        dropFileSearchResources();
      }
      loadToolsResult = await callLoadTools(allowedBaseToolNames);
    } else {
      throw err;
    }
  }
  if (initialFailedSilently(loadToolsResult)) {
    /* Runtime loaders may swallow non-invariant errors and return undefined. Treat that
       the same as a throw when extras were requested — the agent's own
       tools must still load. */
    logger.warn(
      `[allowedTools] loadTools returned no result with ${extraAllowedToolNames.length} added tool(s); retrying without them.`,
    );
    if (!allowedBaseToolNames.includes(Tools.file_search)) {
      dropFileSearchResources();
    }
    loadToolsResult = await callLoadTools(allowedBaseToolNames);
  }

  const {
    toolRegistry: loadedToolRegistry,
    toolContextMap,
    dynamicToolContextMap,
    userMCPAuthMap,
    toolDefinitions: loadedToolDefinitions,
    mcpAvailableTools,
    requestScopedConnections,
    hasDeferredTools: loadedHasDeferredTools,
    deferredToolsEnabled,
    agentBuilderEnabled,
    artifactToolsEnabled,
    scheduleToolsEnabled,
    subscribeToolsEnabled,
    mcpToolAliases,
    mcpSignIns: loadedSignIns,
    actionsEnabled,
    oauthActionToolNames,
    tools: structuredTools,
    primedCodeFiles,
    codeContextEntries,
    codeExecutionContext: loadedCodeExecutionContext,
    repositoryInstructionSource,
  } = loadToolsResult ?? {
    tools: [],
    toolContextMap: {},
    dynamicToolContextMap: {},
    userMCPAuthMap: undefined,
    toolRegistry: undefined,
    mcpAvailableTools: undefined,
    requestScopedConnections: undefined,
    toolDefinitions: [],
    hasDeferredTools: false,
    mcpToolAliases: [],
    mcpSignIns: undefined,
    actionsEnabled: undefined,
    oauthActionToolNames: undefined,
    primedCodeFiles: undefined,
    codeContextEntries: undefined,
    codeExecutionContext: undefined,
    repositoryInstructionSource: undefined,
  };
  const trustedCodeExecutionContext = loadedCodeExecutionContext ?? codeExecutionContext;
  const primaryWorkspace = trustedCodeExecutionContext.codeWorkspace;
  const additionalWorkspaces = trustedCodeExecutionContext.additionalCodeWorkspaces ?? [];
  const workspaces = primaryWorkspace ? [primaryWorkspace, ...additionalWorkspaces] : [];
  const requiresEditPreview = hasActiveFileFieldPolicy(appConfig?.filters, [
    'content',
    'extracted_text',
  ]);
  const allowsEdit = ({ operations }: (typeof workspaces)[number]) =>
    !requiresEditPreview || operations.includes('preview_edit');
  const attachedWorkspaceOperations =
    trustedCodeExecutionContext.environmentType === 'attached'
      ? new Set(
          workspaces.flatMap((workspace) =>
            allowsEdit(workspace)
              ? workspace.operations
              : workspace.operations.filter((operation) => operation !== 'edit_file'),
          ),
        )
      : undefined;
  const attachedWorkspaceCommandTimeoutMaxMs =
    trustedCodeExecutionContext.environmentType === 'attached'
      ? resolveAttachedWorkspaceCommandTimeoutMax(
          trustedCodeExecutionContext.codeEnvironmentConfigSchema,
          trustedCodeExecutionContext.codeWorkspace?.maxCommandTimeoutMs,
        )
      : undefined;
  const attachedWorkspaceCommandTimeoutDefaultMs =
    trustedCodeExecutionContext.environmentType === 'attached'
      ? resolveAttachedWorkspaceCommandTimeoutDefault(
          trustedCodeExecutionContext.codeEnvironmentConfigSchema?.limits?.defaultCommandTimeoutMs,
          attachedWorkspaceCommandTimeoutMaxMs,
        )
      : undefined;
  const attachedWorkspaceReadFileDefaultLines =
    trustedCodeExecutionContext.environmentType === 'attached'
      ? resolveAttachedWorkspaceReadFileLines(
          trustedCodeExecutionContext.codeEnvironmentConfigSchema,
        )
      : undefined;
  const workspaceSecrets = {
    names: trustedCodeExecutionContext.commandSecrets,
    supported: trustedCodeExecutionContext.codeWorkspace?.commandSecrets === true,
    disabled:
      trustedCodeExecutionContext.codeEnvironmentConfigSchema?.workspaces?.commandSecrets === false,
  };
  let toolDefinitions = loadedToolDefinitions;
  let toolRegistry = loadedToolRegistry;
  let hasDeferredTools = loadedHasDeferredTools;

  /**
   * Tolerant filter: anything `loadTools` couldn't resolve (capability
   * disabled, plugin missing, name unknown to the registry) is silently
   * dropped with an attributed debug log. Cross-ecosystem skills authored
   * against tools LibreChat hasn't shipped yet (Claude Code's `edit_file`,
   * etc.) import without breaking — they light up automatically once
   * support lands. Skips when there were no extras to begin with.
   */
  if (extraAllowedToolNames.length > 0) {
    const loadedNames = new Set((toolDefinitions ?? []).map((d) => d.name));
    const dropped = extraAllowedToolNames.filter((n) => !loadedNames.has(n));
    if (dropped.length > 0) {
      logger.debug(
        `[allowedTools] Dropped ${dropped.length} unrecognized tool name(s) from ${perSkillExtras.size} skill(s)`,
      );
    }
  }

  /**
   * Unify code-execution tools around `bash_tool` + `read_file` when the
   * agent explicitly lists `execute_code` in its tools and the admin
   * capability is enabled for the run. The legacy `execute_code` tool
   * (backed by `CodeExecutionToolDefinition` + `primeCodeFiles`) is no
   * longer registered; the string `execute_code` on the agent document
   * stays as the capability-trigger marker but expands into the
   * `bash_tool` + `read_file` pair here. The initial `read_file`
   * definition is code-only; `injectSkillCatalog` upgrades it later in
   * this initializer when skill files are actually available.
   *
   * `effectiveCodeEnvAvailable` is the per-agent truth: the admin-level
   * `params.codeEnvAvailable` AND the agent actually asking for code
   * execution. Computed once and reused by the expansion block below,
   * the `injectSkillCatalog` call, and the returned `InitializedAgent`.
   * Downstream handlers (runtime `configurable`, `primeInvokedSkills`)
   * read it from the stored per-agent value so a skills-only agent
   * never accidentally registers `bash_tool` or primes sandbox files
   * just because the admin globally enabled code execution.
   *
   * Done before provider-tool merging so execute-code-only agents on
   * Google/Vertex still surface as external function definitions when
   * provider-specific tools are also configured. Also before
   * `injectSkillCatalog` so the skill path's own
   * `registerCodeExecutionTools` call upgrades `read_file` from the
   * code-only description to the skill-aware description without adding a
   * duplicate — exactly one copy of each tool reaches the LLM.
   */
  /**
   * Capability marker → definition names its registration produced this run,
   * reported by the registrars themselves. `tool_options` entries keyed by a
   * marker (`execute_code`, `memory`, `skills`) — from a model-spec selection
   * or a hand-edited saved agent — resolve onto exactly these names in the
   * background/intent passes, so the projection cannot drift from what
   * actually got registered.
   */
  const capabilityToolNames = new Map<string, readonly string[]>();
  const recordCapabilityToolNames = (capability: string, toolNames: readonly string[]): void => {
    if (toolNames.length === 0) {
      return;
    }
    const existing = capabilityToolNames.get(capability);
    capabilityToolNames.set(capability, existing ? [...existing, ...toolNames] : toolNames);
  };
  if (effectiveCodeEnvAvailable) {
    const codeExecResult = registerCodeExecutionTools({
      toolRegistry,
      toolDefinitions,
      includeBash: true,
      includeSkillFileInstructions: false,
      enableToolOutputReferences: effectiveCodeEnvAvailable,
      statefulSessions: effectiveStatefulSessions,
      workspaceTools: attachedWorkspaceTools,
      workspaceOperations: attachedWorkspaceOperations,
      workspaceCommandTimeoutMaxMs: attachedWorkspaceCommandTimeoutMaxMs,
      workspaceCommandTimeoutDefaultMs: attachedWorkspaceCommandTimeoutDefaultMs,
      workspaceReadFileDefaultLines: attachedWorkspaceReadFileDefaultLines,
      workspaceEnvironment: primaryWorkspace?.operations.includes('execute_command')
        ? primaryWorkspace.environment
        : undefined,
      workspaceLinkedWorktrees: trustedCodeExecutionContext.codeWorkspace?.linkedWorktrees,
      workspaceNativeSandbox: trustedCodeExecutionContext.codeWorkspace?.nativeSandbox,
      workspaceDetachedCommands: trustedCodeExecutionContext.codeWorkspace?.detachedCommands,
      workspaceSecrets,
    });
    toolDefinitions = codeExecResult.toolDefinitions;
    const names = [...codeExecResult.toolNames];
    for (const definition of workspaceLifecycleDefinitions(trustedCodeExecutionContext)) {
      if (
        toolRegistry?.has(definition.name) ||
        toolDefinitions?.some(({ name }) => name === definition.name)
      )
        continue;
      toolRegistry?.set(definition.name, definition);
      toolDefinitions = [...(toolDefinitions ?? []), definition];
      names.push(definition.name);
    }
    recordCapabilityToolNames(AgentCapabilities.execute_code, names);
  } else if (agentRequestsCodeExec) {
    /**
     * Agent asked for `execute_code` but the admin-level gate is off —
     * surface a debug log so operators tracing "why isn't code
     * interpreter working?" get a clear signal. The event-driven tool
     * loader (`loadToolDefinitionsWrapper`) doesn't log capability-
     * disabled warnings for the definitions-only path, so without this,
     * the tool silently vanishes from the LLM's definitions with no trace.
     */
    logger.debug(
      `[initializeAgent] Agent "${agent.id}" requests execute_code but codeEnvAvailable=${String(params.codeEnvAvailable)}; skipping bash_tool + read_file registration.`,
    );
  }

  /**
   * Expand the `memory` capability marker into the inline `set_memory` +
   * `delete_memory` tool pair, mirroring the `execute_code` expansion above.
   * `params.memoryAvailable` is the full run-level gate (capability enabled,
   * memory configured, user permitted); the marker on `agent.tools` is the
   * per-agent opt-in. The runtime instances are created in the tool service.
   * A temporary turn never changes stored memories, so it registers neither tool.
   */
  const agentRequestsMemory = agentHasInlineMemoryTools({
    tools: agent.tools,
    memory_access: agent.memory_access,
  });
  const inlineMemoryRegistered =
    params.memoryAvailable === true && agentRequestsMemory && !temporaryTurn;
  if (inlineMemoryRegistered) {
    const memoryResult = registerMemoryTools({
      toolRegistry,
      toolDefinitions,
      validKeys: appConfig?.memory?.validKeys,
    });
    toolDefinitions = memoryResult.toolDefinitions;
    recordCapabilityToolNames(AgentCapabilities.memory, memoryResult.toolNames);
    recordConfiguredInstructions(agent, memoryToolUsageGuard);
    contributeContext(agent, ContextPartKeys.memoryGuard, memoryToolUsageGuard);
  } else if (agentRequestsMemory) {
    logger.debug(
      `[initializeAgent] Agent "${agent.id}" requests memory but memoryAvailable=${String(params.memoryAvailable)}, temporary=${String(temporaryTurn)}; skipping set_memory + delete_memory registration.`,
    );
  }

  if (agentBuilderEnabled === true) {
    const agentsConfig = appConfig?.endpoints?.[EModelEndpoint.agents];
    const builderConfig = agentsConfig?.builder;
    const builderResult = registerAgentBuilderTools({
      toolRegistry,
      toolDefinitions,
      config: builderConfig,
      writes: await resolveAgentBuilderWrites({
        config: builderConfig,
        toolApproval: agentsConfig?.toolApproval,
        req: params.req,
        user,
        getRoleByName: db.getRoleByName,
      }),
    });
    toolDefinitions = builderResult.toolDefinitions;
    recordCapabilityToolNames(AgentCapabilities.agent_builder, builderResult.toolNames);
  }

  let hasArtifactTools = false;
  if (artifactToolsEnabled === true && db.getRoleByName) {
    /** What agents make from shared files stays theirs until `publish_artifact` gives it out. */
    const sharesFiles =
      authorizedRunFiles !== undefined ||
      (appConfig?.endpoints?.agents?.fileSharing?.enabled === true &&
        agent.subagents?.shareFiles === true);
    const artifactResult = await registerArtifactTools({
      logger,
      hasWorkspace:
        effectiveCodeEnvAvailable &&
        codeExecutionContext.environmentType !== 'attached' &&
        !sharesFiles,
      config: appConfig,
      toolRegistry,
      toolDefinitions,
      user,
      req: params.req,
      getRoleByName: db.getRoleByName,
    });
    toolDefinitions = artifactResult.toolDefinitions;
    hasArtifactTools = artifactResult.toolNames.length > 0;
    recordCapabilityToolNames(AgentCapabilities.artifact_tools, artifactResult.toolNames);
  }

  /** Deferred unless the agent says otherwise: most turns make no automation. */
  let deferralOptions = agent.tool_options;
  const automations = [
    {
      isEnabled: scheduleToolsEnabled,
      capability: AgentCapabilities.schedule,
      register: registerScheduleTools,
    },
    {
      isEnabled: subscribeToolsEnabled,
      capability: AgentCapabilities.subscribe,
      register: registerSubscribeTools,
    },
  ];
  for (const { isEnabled, capability, register } of automations) {
    if (isEnabled !== true || !db.getRoleByName) continue;
    const registered = await register({
      config: appConfig,
      toolRegistry,
      toolDefinitions,
      user,
      req: params.req,
      getRoleByName: db.getRoleByName,
    });
    toolDefinitions = registered.toolDefinitions;
    recordCapabilityToolNames(capability, registered.toolNames);
    deferralOptions = deferByDefault(deferralOptions, capability);
  }

  if (skillAuthoringAvailable) {
    const skillReadResult = registerCodeExecutionTools({
      toolRegistry,
      toolDefinitions,
      includeBash: false,
      includeSkillFileInstructions: true,
      enableToolOutputReferences: effectiveCodeEnvAvailable,
      workspaceTools: attachedWorkspaceTools,
      workspaceOperations: attachedWorkspaceOperations,
      workspaceCommandTimeoutMaxMs: attachedWorkspaceCommandTimeoutMaxMs,
      workspaceCommandTimeoutDefaultMs: attachedWorkspaceCommandTimeoutDefaultMs,
      workspaceReadFileDefaultLines: attachedWorkspaceReadFileDefaultLines,
    });
    toolDefinitions = skillReadResult.toolDefinitions;
    recordCapabilityToolNames(AgentCapabilities.skills, skillReadResult.toolNames);
  }

  if (effectiveCodeEnvAvailable || skillAuthoringAvailable) {
    const fileAuthoringResult = registerFileAuthoringTools({
      toolRegistry,
      toolDefinitions,
      includeSkillFileInstructions: skillAuthoringAvailable,
      includeCodeEnvInstructions: effectiveCodeEnvAvailable,
      workspaceTools: attachedWorkspaceTools,
      workspaceOperations: attachedWorkspaceOperations,
    });
    toolDefinitions = fileAuthoringResult.toolDefinitions;
    /** File authoring is owned by whichever capability switched it on —
     *  both, when both are active, so either marker's selection governs. */
    if (effectiveCodeEnvAvailable) {
      recordCapabilityToolNames(AgentCapabilities.execute_code, fileAuthoringResult.toolNames);
    }
    if (skillAuthoringAvailable) {
      recordCapabilityToolNames(AgentCapabilities.skills, fileAuthoringResult.toolNames);
    }
  }

  let intentToolNames: string[] | undefined;
  let semanticIntentToolNames: string[] | undefined;
  let semanticIntentBlockedToolNames: string[] | undefined;

  /**
   * Inject the `run_in_background` param into eligible opted-in tools and
   * register the `check_background_task` poll tool. Runs after all built-in
   * tool registration so the full, final `toolDefinitions` set is considered.
   * Opt-in is per-tool via `tool_options` for both saved and ephemeral agents;
   * the code-execution pair is background-native and needs no opt-in.
   */
  let backgroundToolNames: string[] | undefined;
  if (params.backgroundToolsAvailable === true) {
    /** Tool names embed `normalizeServerName(server)` (see MCP.js tool keys)
     *  while `mcpConfig` keys the original name, so index the ephemeral
     *  servers by their normalized form. */
    /** One that the agent uses with a key of its own is reached over the run's connection too. */
    const keyedServerNames = getKeyedServers(agent).map(normalizeServerName);
    const ephemeralServerNames = new Set(keyedServerNames);
    for (const [serverName, serverConfig] of Object.entries(appConfig?.mcpConfig ?? {})) {
      if (serverConfig != null && requiresEphemeralUserConnection(serverConfig)) {
        ephemeralServerNames.add(normalizeServerName(serverName));
      }
    }
    /** Resolve the boundary against every configured server, not just the
     *  ephemeral subset: a non-ephemeral name ending in an ephemeral one would
     *  otherwise be misread as ephemeral. */
    const allServerNames = [
      ...Object.keys(appConfig?.mcpConfig ?? {}).map(normalizeServerName),
      ...keyedServerNames,
    ];
    const oauthActionNames = new Set(oauthActionToolNames ?? []);
    const backgroundResult = applyBackgroundToolCalls({
      toolDefinitions,
      toolRegistry,
      toolOptions: agent.tool_options,
      capabilityToolNames,
      endsWithRun: params.backgroundEndsWithRun,
      /** Tools of ephemeral request-scoped MCP servers (runtime body
       *  placeholders) never get the param: their connection dies at request
       *  end, so the executor would only downgrade the call to foreground.
       *  Unknown servers stay eligible — the executor's per-instance tag is
       *  the fail-safe for those. OAuth-backed action tools are excluded too:
       *  a detached call can block on an interactive login prompt the user
       *  never sees. */
      excludeTool: (toolName) => {
        if (oauthActionNames.has(toolName)) {
          return true;
        }
        const [, serverName] = splitMCPToolKey(toolName, allServerNames);
        return serverName != null && ephemeralServerNames.has(serverName);
      },
    });
    toolDefinitions = backgroundResult.toolDefinitions;
    if (backgroundResult.backgroundToolNames.length > 0) {
      backgroundToolNames = backgroundResult.backgroundToolNames;
    }
  }

  /** Check for tool presence from either full instances or definitions (event-driven mode) */
  const hasAgentTools = (structuredTools?.length ?? 0) > 0 || (toolDefinitions?.length ?? 0) > 0;
  const providerTools = resolveProviderToolConflicts({
    provider: agent.provider,
    tools: options.tools,
    toolDefinitions,
    webSearchDenied,
  });
  const hasProviderTools = (providerTools?.length ?? 0) > 0;
  /** The provider's own search or URL retrieval returns web text no hook sees; skill learning
   *  treats it as such. */
  const providerWebSearch =
    hasProviderWebSearch(providerTools, llmConfig) ||
    providerTools?.some(
      (tool) => tool != null && typeof tool === 'object' && 'urlContext' in tool,
    ) === true;

  let tools: GenericTool[] = hasProviderTools
    ? (providerTools as GenericTool[])
    : (structuredTools ?? []);

  if (isGoogleToolCombinationProvider(agent.provider) && hasProviderTools && hasAgentTools) {
    assertGoogleToolCombinationSupport(llmConfig.model);
    if (
      shouldIncludeGoogleServerSideToolInvocations({
        provider: agent.provider,
        hasProviderTools,
        hasAgentTools,
      })
    ) {
      enableGoogleServerSideToolInvocations({ agent, llmConfig });
    }
    if (structuredTools?.length) {
      tools = structuredTools.concat(providerTools as GenericTool[]);
    }
  } else if (
    (agent.provider === Providers.OPENAI ||
      agent.provider === Providers.AZURE ||
      agent.provider === Providers.ANTHROPIC) &&
    hasProviderTools &&
    structuredTools?.length
  ) {
    tools = structuredTools.concat(providerTools as GenericTool[]);
  }

  agent.model_parameters = { ...options.llmConfig } as Agent['model_parameters'];
  if (options.configOptions) {
    (agent.model_parameters as Record<string, unknown>).configuration = options.configOptions;
  }
  retainAgentInferenceInput(agent, provider, {
    ...inference.parameters,
    ...inference.customParameters,
  });

  /**
   * Resolves an `instructionsPrompt` link before special-vars substitution, so
   * a linked prompt's `{{current_date}}`-style placeholders are replaced the
   * same way inline instructions are. A link without a resolver, or one that
   * resolves to `unavailable`, continues the turn with empty instructions
   * rather than failing initialization — the inline-text fallback is AI-2150.
   * The resolution itself started well above, in parallel with everything
   * between; this only awaits it.
   */
  let instructionsPromptFacts: LinkedInstructionsFacts | undefined;
  if (instructionsPromptLink) {
    if (linkedInstructionsPromise) {
      const linkedResult = await linkedInstructionsPromise;
      if (linkedResult.status === 'resolved') {
        agent.instructions = linkedResult.prompt;
        instructionsPromptFacts = linkedResult.facts;
      } else {
        agent.instructions = '';
        logger.warn(
          `[initializeAgent] Linked instructions unavailable for agent ${agent.id} (group ${instructionsPromptLink.groupId}): ${linkedResult.reason}`,
        );
      }
    } else {
      agent.instructions = '';
      logger.warn(
        `[initializeAgent] Agent ${agent.id} links instructions to group ${instructionsPromptLink.groupId} but no resolver was provided; continuing with empty instructions`,
      );
    }
  }

  /** Without a conversation to date from, the turn dates the prompt. */
  const clock: Pick<AgentExecutionContext, 'turnStartedAt' | 'conversationCreatedAt'> = datedByTurn
    ? { turnStartedAt: runtime.turnStartedAt }
    : runtime;
  const earlier = agent as Pick<
    InitializedAgent,
    'dynamicToolContextMap' | 'statesTime' | 'source'
  >;
  let { statesTime } = earlier;
  let temporalInstructions: string | undefined = !instructionsPromptLink
    ? getTemporalAgentInstructions(earlier.dynamicToolContextMap)
    : undefined;
  if (datedByTurn && temporalInstructions && earlier.source) {
    temporalInstructions = undefined;
    agent.instructions = earlier.source.instructions;
  }
  if (agent.instructions && agent.instructions !== '') {
    const resolvedInstructions = replaceSpecialVars({
      text: agent.instructions,
      user: user ? (user as unknown as TUser) : null,
      now: getPromptTime(clock),
      timezone: runtime.requestBody.timezone,
    });
    if (hasTemporalSpecialVars(agent.instructions)) {
      /**
       * The template, before resolution. The instructions are still configuration: recording the
       * unresolved form means editing them retires the identity while the clock does not move it.
       */
      const instructionTemplate = replaceSpecialVars({
        text: agent.instructions,
        user: user ? (user as unknown as TUser) : null,
        now: new Date(0),
        timezone: 'UTC',
      });
      statesTime = timeSpecialVarRegex.test(agent.instructions);
      agent.instructions = undefined;
      recordConfiguredInstructions(agent, instructionTemplate);
      if (isDatedByConversation(clock)) {
        if (
          hasActivePiiFields(appConfig?.filters?.agentInstructions?.pii, [
            'additional_instructions',
          ])
        ) {
          assertModelBoundContent({
            filters: appConfig?.filters,
            agents: [{ additional_instructions: resolvedInstructions }],
          });
        }
        temporalInstructions = resolvedInstructions;
      } else {
        contributeContext(agent, ContextPartKeys.temporal, resolvedInstructions);
      }
    } else {
      agent.instructions = resolvedInstructions;
    }
  }

  const repositoryInstructionBlock = repositoryInstructionSource
    ? await repositoryInstructionSource.load({
        mode: agent.repositoryInstructions,
        signal: params.signal,
        assertContent: (content) =>
          assertModelBoundContent({
            filters: appConfig?.filters,
            agents: [{ instructions: content }],
          }),
      })
    : undefined;
  if (repositoryInstructionBlock) {
    agent.instructions = [agent.instructions, repositoryInstructionBlock]
      .filter(Boolean)
      .join('\n\n');
  }

  /** An agent with both gets one way to make artifacts: the tools, whenever it has them. */
  if (agent.artifacts && !hasArtifactTools) {
    const artifactsPromptResult = generateArtifactsPrompt({
      endpoint: agent.provider,
      artifacts: agent.artifacts,
    });
    if (artifactsPromptResult) {
      recordConfiguredInstructions(agent, artifactsPromptResult);
      contributeContext(agent, ContextPartKeys.artifacts, artifactsPromptResult);
    }
  }

  const visuals = generateVisualsPrompt({
    kinds: params.visualsAvailable === true && agent.visuals !== false,
    custom: agent.custom_visuals !== false ? params.customVisuals : undefined,
  });
  if (visuals) {
    recordConfiguredInstructions(agent, visuals);
    contributeContext(agent, ContextPartKeys.visuals, visuals);
  }

  let skillCount = 0;
  /**
   * IDs authorized for runtime skill execution — starts as the ACL-scoped set
   * and gets replaced with the active-filtered subset after catalog injection.
   * Ensures `getSkillByName` cannot resolve a deactivated skill even if the
   * LLM (or a direct-invocation path) names one.
   */
  let executableSkillIds = accessibleSkillIds;
  let activeSkillNames: Set<string> | undefined;
  let shownSkillIds: string[] | undefined;
  /**
   * Authoring runs go through catalog injection even with nothing accessible:
   * `injectSkillCatalog` owns the `skill` tool registration, and a model that
   * can write `skills/{skillName}/SKILL.md` needs the tool bound at init to
   * invoke what it creates later in the same conversation.
   */
  if ((accessibleSkillIds && accessibleSkillIds.length > 0) || skillAuthoringAvailable) {
    const skillResult = await injectSkillCatalog({
      agent,
      toolDefinitions,
      toolRegistry,
      accessibleSkillIds: accessibleSkillIds ?? [],
      skillAuthoringAvailable,
      contextWindowTokens: Number(agentMaxContextTokens) || 200_000,
      listSkillsByAccess: db?.listSkillsByAccess,
      codeEnvAvailable: effectiveCodeEnvAvailable,
      statefulSessions: effectiveStatefulSessions,
      workspaceTools: attachedWorkspaceTools,
      workspaceOperations: attachedWorkspaceOperations,
      userId: user?.id,
      workspaceCommandTimeoutMaxMs: attachedWorkspaceCommandTimeoutMaxMs,
      workspaceCommandTimeoutDefaultMs: attachedWorkspaceCommandTimeoutDefaultMs,
      workspaceReadFileDefaultLines: attachedWorkspaceReadFileDefaultLines,
      workspaceEnvironment: primaryWorkspace?.operations.includes('execute_command')
        ? primaryWorkspace.environment
        : undefined,
      workspaceLinkedWorktrees: trustedCodeExecutionContext.codeWorkspace?.linkedWorktrees,
      workspaceNativeSandbox: trustedCodeExecutionContext.codeWorkspace?.nativeSandbox,
      workspaceDetachedCommands: trustedCodeExecutionContext.codeWorkspace?.detachedCommands,
      workspaceSecrets,
      skillStates,
      defaultActiveOnShare: params.defaultActiveOnShare,
      selectedByAgent,
      maxCatalogSkills: skillConfig?.maxCatalogSkills,
      maxCatalogDescriptionChars: skillConfig?.maxCatalogDescriptionChars,
      resolvedCatalog: resolvedSkillCatalog,
    });
    toolDefinitions = skillResult.toolDefinitions;
    skillCount = skillResult.skillCount;
    executableSkillIds = skillResult.activeSkillIds;
    activeSkillNames = skillResult.activeSkillNames;
    shownSkillIds = skillResult.shownSkillIds;
    recordCapabilityToolNames(AgentCapabilities.skills, skillResult.toolNames);
  }

  /**
   * Intent labels run LAST, after every registration step — the skill
   * catalog above both appends its own definition and REPLACES upgraded ones
   * (e.g. the skill-aware `read_file`), so an earlier injection would be
   * clobbered. Injection PREPENDS while background's param APPENDS, so
   * `intent` is the first schema property regardless of this ordering.
   * The sanitize pass then enforces the flip side: with the capability off
   * it strips SDK-native intent labels (a real admin kill switch); with it
   * on it enforces explicit per-tool opt-outs on late-registered
   * definitions. Both are marker-guarded — a tool's own `intent` business
   * parameter is never touched.
   */
  if (params.toolIntentsAvailable === true) {
    const intentResult = applyIntentLabels({
      toolDefinitions,
      toolRegistry,
      toolOptions: agent.tool_options,
      capabilityToolNames,
    });
    toolDefinitions = intentResult.toolDefinitions;
    if (intentResult.intentToolNames.length > 0) {
      intentToolNames = intentResult.intentToolNames;
    }
  }
  const intentSanitized = sanitizeIntentLabels({
    toolDefinitions,
    toolRegistry,
    toolOptions: agent.tool_options,
    capabilityEnabled: params.toolIntentsAvailable === true,
    capabilityToolNames,
  });
  toolDefinitions = intentSanitized.toolDefinitions;
  if (intentSanitized.semanticIntentToolNames.length > 0) {
    semanticIntentToolNames = intentSanitized.semanticIntentToolNames;
  }
  if (intentSanitized.semanticIntentBlockedToolNames.length > 0) {
    semanticIntentBlockedToolNames = intentSanitized.semanticIntentBlockedToolNames;
  }

  if (primaryWorkspace && additionalWorkspaces.length && toolDefinitions) {
    toolDefinitions = toolDefinitions.map((definition) => {
      const operation =
        definition.name === BashExecutionToolDefinition.name
          ? 'execute_command'
          : workspaceFileOperation(definition.name);
      if (!operation || !definition.parameters) {
        return definition;
      }
      const targets = workspaces.filter(
        (workspace) =>
          workspace.operations.includes(operation) &&
          (operation !== 'edit_file' || allowsEdit(workspace)),
      );
      if (!targets.some(({ workspaceId }) => workspaceId !== primaryWorkspace.workspaceId)) {
        return definition;
      }
      const updated = {
        ...definition,
        parameters: {
          ...definition.parameters,
          properties: {
            ...definition.parameters.properties,
            workspace: workspaceTargetParameter(targets.map(({ workspaceId }) => workspaceId)),
          },
        },
      };
      toolRegistry?.set(updated.name, updated);
      return updated;
    });
  }

  /**
   * Deferral runs on the final definition set so system tools registered above
   * (code, memory, file authoring, the skill catalog) can be deferred like MCP
   * tools, and a definition the intent pass replaced is deferred in its final
   * form. A loader that returned early for an agent with no configured tools
   * reports no capability, so the endpoint's capability list decides then.
   */
  const deferralEnabled =
    deferredToolsEnabled ??
    (appConfig?.endpoints?.[EModelEndpoint.agents]?.capabilities ?? []).includes(
      AgentCapabilities.deferred_tools,
    );
  if (deferralEnabled) {
    const deferral = applyDeferredToolLoading({
      toolDefinitions,
      toolRegistry,
      toolOptions: deferralOptions,
      capabilityToolNames,
      provider: agent.provider,
      hasDeferredTools,
    });
    toolDefinitions = deferral.toolDefinitions;
    toolRegistry = deferral.toolRegistry;
    hasDeferredTools = deferral.hasDeferredTools;
  }

  /**
   * One tool for each MCP server this agent goes without until its user signs in. Last, so
   * that no pass above labels, defers or backgrounds it, and an agent without any keeps the
   * exact definitions it had.
   */
  ({ toolDefinitions, toolRegistry } = registerMCPSignInTools({
    signIns: [
      ...(loadedSignIns ?? []),
      /** Read from the agent's own selection: `agent.tools` no longer names a skipped server. */
      ...unattendedMCPSignIns(
        omittedSignInServers(params.req, agent.id, [
          ...(inputAgent.tools ?? []),
          ...extraAllowedToolNames,
        ]),
      ),
    ],
    toolDefinitions,
    toolRegistry,
    selected: requestedToolNames,
    toolOptions: agent.tool_options,
    canAddTools: agent.sdk_runtime == null,
    limit: (definitions) =>
      limitToolSurfaceForModel(
        {
          provider: agent.provider,
          model: agent.model_parameters?.model ?? agent.model ?? undefined,
        },
        { toolDefinitions: definitions, toolRegistry: undefined },
      ).toolDefinitions,
    defer: (added) => {
      if (!deferralEnabled) {
        return added;
      }
      const deferral = applyDeferredToolLoading({
        toolDefinitions: added.toolDefinitions,
        toolRegistry: added.toolRegistry,
        toolOptions: agent.tool_options,
        capabilityToolNames,
        provider: agent.provider,
      });
      return {
        ...added,
        toolDefinitions: deferral.toolDefinitions,
        toolRegistry: deferral.toolRegistry ?? added.toolRegistry,
      };
    },
  }));

  const hasFinalAgentTools =
    (structuredTools?.length ?? 0) > 0 || (toolDefinitions?.length ?? 0) > 0;
  if (isGoogleToolCombinationProvider(agent.provider) && hasProviderTools && hasFinalAgentTools) {
    assertGoogleToolCombinationSupport(llmConfig.model);
    if (
      shouldIncludeGoogleServerSideToolInvocations({
        provider: agent.provider,
        hasProviderTools,
        hasAgentTools: hasFinalAgentTools,
      })
    ) {
      enableGoogleServerSideToolInvocations({ agent, llmConfig });
    }
  }

  const agentMaxContextNum = Number(agentMaxContextTokens) || DEFAULT_MAX_CONTEXT_TOKENS;
  const maxOutputTokensNum = Number(maxOutputTokens) || 0;
  const outputReserve = getGoogleOutputReserve(tokensModel ?? '', maxOutputTokensNum);
  const sharedInputLimit =
    agent.provider === Providers.GOOGLE || agent.provider === Providers.VERTEXAI
      ? (getGoogleInputTokenLimit(tokensModel ?? '', maxOutputTokensNum) ?? Infinity)
      : Infinity;
  const contextLimit =
    maxContextTokens != null && maxContextTokens > 0 ? maxContextTokens : undefined;
  // An explicit limit supplies the window only when the provider window is unknown.
  const contextWindow = modelContextTokens ?? contextLimit ?? DEFAULT_MAX_CONTEXT_TOKENS;
  const baseContextTokens = Math.max(
    0,
    Math.min(contextWindow - outputReserve, sharedInputLimit, contextLimit ?? Infinity),
  );

  const toMongoFiles = (files: Array<TFile | undefined> | undefined): IMongoFile[] =>
    (files ?? []).filter((a): a is TFile => a != null).map((a) => a as unknown as IMongoFile);

  const loadedFileToolNames = new Set([
    ...(structuredTools ?? []).map((tool) => tool.name),
    ...(toolDefinitions ?? []).map((tool) => tool.name),
  ]);
  const finalFileConsumers: TurnFileConsumers = {
    executeCode:
      wantsCodeFiles &&
      (loadedFileToolNames.has(Tools.execute_code) ||
        (loadedFileToolNames.has('bash_tool') && loadedFileToolNames.has('read_file'))),
    fileSearch: wantsSearchFiles && loadedFileToolNames.has(Tools.file_search),
  };
  const consumersChanged =
    fileConsumers.executeCode !== finalFileConsumers.executeCode ||
    fileConsumers.fileSearch !== finalFileConsumers.fileSearch;
  Object.assign(fileConsumers, finalFileConsumers);
  const finalizeAttachments = (files: Array<TFile | undefined> | undefined): IMongoFile[] => {
    const hydrated = toMongoFiles(files);
    return consumersChanged
      ? applyTurnDelivery(hydrated, { routing: deliveryRouting, consumers: fileConsumers })
      : hydrated;
  };
  const finalAttachments = finalizeAttachments(primedAttachments);
  const finalRequestAttachments = consumersChanged
    ? applyTurnDelivery(
        (primedRequestAttachments ?? []).filter((file): file is TFile => file != null),
        {
          routing: deliveryRouting,
          consumers: fileConsumers,
        },
      )
    : primedRequestAttachments;
  const requestAttachments = toMongoFiles(finalRequestAttachments);
  const agentContextAttachments = finalizeAttachments(primedAgentContextAttachments);
  if (consumersChanged) {
    /* A loader may drop a reader, including a skill extra on retry. Newly model-bound text
     * must pass admission before it can escape initialization, just like initial fallback. */
    const admissionFileIds = new Set(
      (authorizedRunFiles ?? requestUsageFiles).map((file) => file.file_id),
    );
    assertAgentAttachmentLimits({
      attachments: requestAttachments.filter(
        (file) => admissionFileIds.has(file.file_id) && isModelBoundAttachmentFile(file),
      ),
      fileConfig: appConfig?.fileConfig,
      endpoint: agent.endpoint ?? '',
      endpointType: endpointFileType,
    });
    assertModelBoundContent({
      filters: appConfig?.filters,
      files: [...finalAttachments, ...requestAttachments, ...agentContextAttachments],
    });
  }
  const currentTurnFileIds = new Set(
    (authorizedRunFiles ?? sentRequestFiles).map((file) => file.file_id),
  );
  if (
    unextractedCodeSpreadsheets.size > 0 &&
    requestAttachments.some(
      (file) =>
        currentTurnFileIds.has(file.file_id) &&
        unextractedCodeSpreadsheets.has(file.file_id) &&
        file.llmDeliveryPath === 'text' &&
        !hasModelReadableText(file),
    )
  ) {
    throw new CodeInterpreterSpreadsheetUnavailableError();
  }
  const currentRequestFileIds = new Set(requestFileIds);
  const currentRequestAttachments: TFile[] = (finalRequestAttachments ?? [])
    .filter((file): file is TFile => file != null && currentRequestFileIds.has(file.file_id))
    .map((file) => ({
      ...file,
      user: String(file.user),
      ...(file._id == null ? {} : { _id: String(file._id) }),
    }));

  const compatibilityAttachments =
    finalAttachments.length > 0
      ? finalAttachments
      : requestAttachments.concat(agentContextAttachments);

  const endpointConfigs = appConfig?.endpoints;
  const providerConfig =
    customEndpointConfig ?? endpointConfigs?.[agent.provider as keyof typeof endpointConfigs];
  const providerMaxToolResultChars =
    providerConfig != null &&
    typeof providerConfig === 'object' &&
    !Array.isArray(providerConfig) &&
    'maxToolResultChars' in providerConfig
      ? (providerConfig.maxToolResultChars as number | undefined)
      : undefined;
  const maxToolResultCharsResolved =
    providerMaxToolResultChars ?? endpointConfigs?.all?.maxToolResultChars;
  const fileAuthoringToolNames = new Set(
    (toolDefinitions ?? [])
      .filter((toolDefinition) => isFileAuthoringToolDefinition(toolDefinition))
      .map((toolDefinition) => toolDefinition.name),
  );

  const skillCodeFileLocation = getCodeFileLocation(trustedCodeExecutionContext);
  const tagPrimeLocation = <T extends ResolvedSkillPrime>(
    primes: T[] | undefined,
  ): T[] | undefined =>
    skillCodeFileLocation === 'sandbox' || primes == null
      ? primes
      : primes.map((prime) => ({ ...prime, codeFileLocation: skillCodeFileLocation }));
  const tagStoredReferences = <T extends ResolvedSkillPrime>(
    primes: T[] | undefined,
  ): T[] | undefined =>
    primes?.map((prime) => {
      const storedReferences = keepsSkillReferences(prime, appConfig);
      return storedReferences ? { ...prime, storedReferences } : prime;
    });
  /** Only the primary agent's primes reach the model, so only those can carry the learning footer. */
  const guided = (prime: ResolvedSkillPrime): boolean =>
    shouldGuideSkill({ req: params.req, skill: prime, authoring: skillAuthoringAvailable });
  const guidePrimes = <T extends ResolvedSkillPrime>(primes: T[] | undefined): T[] | undefined =>
    isInitialAgent && primes?.some(guided)
      ? primes.map((prime) => (guided(prime) ? { ...prime, guidance: true } : prime))
      : primes;

  const initializedAgent: InitializedAgent = {
    ...agent,
    source,
    subagents: resolveSubagents(agent.subagents, appConfig?.endpoints?.agents?.capabilities ?? []),
    azureOptions: options.azureOptions,
    resendFiles,
    ...(excludedFileIds.length > 0 ? { excludedFiles: excludedFileIds } : {}),
    imageDetail,
    ...(vision != null ? { vision } : {}),
    deliveryRouting,
    toolRegistry,
    mcpAvailableTools,
    requestScopedConnections,
    tool_resources: runtimeToolResources,
    userMCPAuthMap,
    toolDefinitions,
    selectedToolNames: requestedToolNames,
    hasDeferredTools,
    mcpToolAliases,
    backgroundToolNames,
    intentToolNames,
    semanticIntentToolNames,
    semanticIntentBlockedToolNames,
    actionsEnabled,
    accessibleMcpServerNames: resolvedAuditNames,
    baseContextTokens,
    memoryToolsRegistered: inlineMemoryRegistered,
    codeEnvAvailable: effectiveCodeEnvAvailable,
    statefulCodeSessions: effectiveStatefulSessions,
    statefulCodeEnvironment,
    codeSessionKey: trustedCodeExecutionContext.codeSessionKey,
    codeExecutionContext: trustedCodeExecutionContext,
    reasoningKey: customEndpointConfig?.customParams?.reasoningKey,
    includeReasoningHistory: customEndpointConfig?.customParams?.includeReasoningHistory,
    skillAuthoringAvailable,
    fileAuthoringToolNames: fileAuthoringToolNames.size > 0 ? fileAuthoringToolNames : undefined,
    ...(providerWebSearch && { providerWebSearch }),
    skillCount,
    accessibleSkillIds: executableSkillIds,
    activeSkillNames,
    skillScope: {
      selectedByAgent,
      ids: accessibleSkillIds?.map(String) ?? [],
      ...(parts.source && { plugins: parts.source }),
    },
    shownSkillIds,
    manualSkillPrimes: guidePrimes(tagStoredReferences(tagPrimeLocation(manualSkillPrimes))),
    alwaysApplySkillPrimes: guidePrimes(
      tagStoredReferences(tagPrimeLocation(alwaysApplySkillPrimes)),
    ),
    attachments: compatibilityAttachments,
    requestAttachments,
    currentRequestAttachments,
    agentContextAttachments,
    fileConsumers,
    toolContextMap: toolContextMap ?? {},
    statesTime: temporalInstructions != null && statesTime === true,
    dynamicToolContextMap: temporalInstructions
      ? { ...dynamicToolContextMap, [AGENT_TEMPORAL_INSTRUCTIONS_KEY]: temporalInstructions }
      : (dynamicToolContextMap ?? {}),
    useLegacyContent: !!options.useLegacyContent,
    tools: (tools ?? []) as GenericTool[] & string[],
    maxToolResultChars: maxToolResultCharsResolved,
    provisionState,
    provisionWarnings:
      provisionWarnings != null && provisionWarnings.length > 0 ? provisionWarnings : undefined,
    maxContextTokens:
      contextLimit != null
        ? Math.min(contextLimit, sharedInputLimit)
        : Math.max(
            1024,
            Math.round(
              Math.min(agentMaxContextNum - outputReserve, sharedInputLimit) *
                (1 - DEFAULT_RESERVE_RATIO),
            ),
          ),
    primedCodeFiles,
    codeContextEntries,
    endpointTokenConfig: options.endpointTokenConfig,
    instructionsPromptFacts,
  };

  prepareQueuedCodeFileContext(initializedAgent, [initializedAgent], user?.id);
  const queuedSearchContext = prepareQueuedFileSearchContext(initializedAgent);
  const queuedFileContext = initializedAgent.dynamicToolContextMap?.queued_code_files;
  const oversizedFileContext = initializedAgent.dynamicToolContextMap?.oversized_code_files;
  const modelBoundQueuedNotes = [queuedFileContext, oversizedFileContext, queuedSearchContext]
    .filter((note): note is string => typeof note === 'string')
    .map((content) => ({ content }));
  if (modelBoundQueuedNotes.length > 0) {
    assertModelBoundContent({
      filters: appConfig?.filters,
      files: modelBoundQueuedNotes,
    });
  }

  /**
   * Usage is recorded only once initialization has fully succeeded — every
   * step above (tool loading, resource priming, provider setup, the queued
   * code file content check just above) has already run without throwing. A
   * resolved link with no `instructionsPromptFacts` never reaches here; an
   * initialization that throws after resolution never reaches here either,
   * so it records no use. Fire-and-forget: the turn does not wait on the
   * increment, and `recordUse` itself catches and logs its own errors. The
   * `typeof` guard is load-bearing, not defensive noise: `resolveLinkedInstructions`
   * is typed as a plain callable in `InitializeAgentParams`, so a
   * caller-supplied plain function (matching the type but not the resolver's
   * `Object.assign(resolve, { recordUse })` shape) would otherwise throw here
   * — after initialization has already fully succeeded — rather than
   * silently recording no usage.
   */
  if (
    instructionsPromptFacts &&
    (params.recordLinkedPromptUsage ?? true) &&
    typeof params.resolveLinkedInstructions?.recordUse === 'function'
  ) {
    params.resolveLinkedInstructions.recordUse(instructionsPromptFacts);
    db?.turnUsage?.prompt(instructionsPromptFacts.groupId);
  }

  return initializedAgent;
}
