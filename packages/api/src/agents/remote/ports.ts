import type {
  EventHandler,
  StandardGraph,
  ToolEndCallback as GraphToolEndCallback,
} from '@librechat/agents';
import type {
  AppConfig,
  UserMethods,
  MessageMethods,
  ConversationMethods,
} from '@librechat/data-schemas';
import type { Agent, ResourceType, TAttachment, TFile } from 'librechat-data-provider';
import type {
  RemoteRunAgents,
  RemoteHandoffDeps,
  RemoteHandoffParams,
  RemoteSubagentsDeps,
  RemoteSubagentsParams,
} from './discovery';
import type {
  ResponseStageInput,
  loadForegroundResponseHistory,
  ResponsePersistenceDependencies,
} from '../responses/foreground';
import type {
  InitializeAgentDbMethods,
  InitializeAgentParams,
  InitializedAgent,
} from '../initialize';
import type {
  OpenAIRunContextDeps,
  OpenAIRunContextParams,
  PreparedOpenAIRunPrompt,
} from './prompt';
import type {
  PrimeInvokedSkillsForProfilesDeps,
  primeInvokedSkillsForProfiles,
} from '../skillFiles';
import type {
  ResponseExecutionRuntime,
  createResponseExecutionRuntime,
} from '../responses/runtime';
import type { GeneratedFileQueueDeps, createGeneratedFileQueue } from '~/files/provision/callback';
import type { DiscoverConnectedAgentsDeps, DiscoverConnectedAgentsResult } from '../discovery';
import type { AgentTokenContextLike, RecordUsageDeps, TokenConfigStore } from '../usage';
import type { ChatRunFileBindings, createChatRunFileBindings } from '../files/binding';
import type { ResponseTracker, StreamHandlerConfig } from '../responses/handlers';
import type { SkillHost, ToolExecuteOptions, ToolEndCallback } from '../handlers';
import type { createResponseAccountingSnapshot } from '../responses/accounting';
import type { resolveAdmittedCodeEnvironmentDecision } from '~/code/decision';
import type { ResponseTitle, ResponseTitleParams } from '../responses/title';
import type { ResolveChatProjectContextDeps } from '~/projects/context';
import type { GetRemoteAgentPermissionsDeps } from '~/apiKeys/service';
import type { BalanceReservation } from '~/middleware/checkBalance';
import type { createChatCompletionOutput } from '../openai/output';
import type { UsageMetadata } from '~/stream/interfaces/IJobStore';
import type { OwnerTextFactory } from '~/protection/private/owner';
import type { ResponseStreamFailure } from '../responses/service';
import type { LoadSkillStatesParams } from '~/skills/skillStates';
import type { RemoteSdkFileTurn } from '../remoteSdk/attachments';
import type { BulkWriteDeps, PricingFns } from '../transactions';
import type { ChatCompletionResponse } from '../openai/types';
import type { announceReply } from '~/conversations/announce';
import type { buildAgentScopedContext } from '../attachments';
import type { ToolRoleGrants } from '~/tools/rolePermissions';
import type { CheckAccessParams } from '~/middleware/access';
import type { resolveCallerParameters } from './parameters';
import type { maybePrewarmCodeSandbox } from '../prewarm';
import type { ProjectGrantDeps } from '~/projects/access';
import type { PreparedTools, ToolBatch } from '../batch';
import type { openRunContext } from '../turnContext/run';
import type { AgentExecutionContext } from '../runtime';
import type { SkillAccessDeps } from '~/skills/access';
import type { AgentExecutionConnection } from './host';
import type { OpenAIWriter } from '../openai/handlers';
import type { ParsedServerConfig } from '~/mcp/types';
import type { openRemoteMemories } from './memories';
import type { UsageWriter } from '~/insights/record';
import type { AgentRunAdmission } from '../balance';
import type { WebHistoryHost } from './webHistory';
import type { KeyRunRecorder } from '../keyRuns';
import type { FileInputHost } from './documents';
import type { KeyInput } from '~/apiKeys/grants';
import type { KeptCallFlows } from '~/mcp/kept';
import type { checkMCPLoad } from './mcp';
import type { createRun } from '../run';

type WithoutHttp<T> = Omit<T, 'req' | 'res'>;
type DefinitionRequest = Parameters<NonNullable<InitializeAgentParams['loadTools']>>[0];
type LoadedTools = Awaited<ReturnType<ToolExecuteOptions['loadTools']>>;

/** What a run asks the host's tool loader for when it needs the definitions of an agent's tools. */
export interface RemoteToolDefinitionsParams
  extends Pick<
    DefinitionRequest,
    | 'requestBody'
    | 'tool_resources'
    | 'codeExecutionContext'
    | 'attachedEnvironmentOptOut'
    | 'accessibleMcpServerNames'
    | 'prefetchRepositoryInstructions'
  > {
  agent: Pick<
    DefinitionRequest,
    'tools' | 'actions' | 'model' | 'provider' | 'tool_options' | 'repositoryInstructions'
  > & { id: string };
  agentResourceType: ResourceType.REMOTE_AGENT;
  definitionsOnly: boolean;
  unattended: boolean;
  signal?: AbortSignal;
  streamId: string | null;
  jobCreatedAt?: number;
}

/** What a run asks the host's tool loader for when the model calls tools. */
export interface RemoteToolExecutionParams extends ToolBatch<RemoteToolContext> {
  agent: Agent;
  agentResourceType: ResourceType.REMOTE_AGENT;
  unattended: boolean;
  conversationId: string;
  requestBody: AgentExecutionContext['requestBody'];
  streamId?: string | null;
  jobCreatedAt?: number;
}

export interface RemoteToolEndOptions {
  /** The files of the run that are still being saved, so that it ends after them. */
  artifactPromises: Promise<TAttachment | TFile | null>[];
  queueGeneratedFile: ReturnType<typeof createGeneratedFileQueue>;
  streamId?: string | null;
  jobCreatedAt?: number;
}

/** What a run's conversation turned out to be, for every later step and for the helpers that
 *  read it from the request. A field that is given is recorded, even as `undefined`. */
export type RemoteTurnFacts = Partial<
  Pick<
    AgentExecutionContext,
    'turnStartedAt' | 'conversationCreatedAt' | 'resolvedConversation' | 'chatProjectContext'
  >
>;

type SkillMethods = Required<
  Pick<InitializeAgentDbMethods, 'listSkillsByAccess' | 'listAlwaysApplySkills' | 'getSkillByName'>
>;
type ResponsePricing = NonNullable<
  Parameters<typeof createResponseAccountingSnapshot>[0]['billing']
>;
type SkillId = NonNullable<InitializeAgentParams['accessibleSkillIds']>[number];

/** What a run keeps of each of its agents for the model's tool calls and for pricing usage. */
export interface RemoteToolContext
  extends AgentTokenContextLike,
    PreparedTools,
    Pick<InitializedAgent, 'provisionState' | 'codeExecutionContext'> {
  agent: Agent;
}

/** What the app needs to know of a run to let its agents share files. */
export interface RunFileInputs
  extends Pick<
    Parameters<typeof createChatRunFileBindings>[0],
    | 'req'
    | 'createdAt'
    | 'loadFiles'
    | 'filterFiles'
    | 'requestFiles'
    | 'getInputs'
    | 'artifactPromises'
    | 'emitAttachment'
  > {
  contexts: Map<string, RemoteToolContext>;
}

/** What the run's steps use of the files its agents share. */
export type RemoteRunFiles = ChatRunFileBindings<RemoteToolContext>;

/** The files one run's agents share, from its caller's documents to what its subagents publish. */
export interface RemoteRunFileTurn {
  /** Reads the caller's stored documents for their admission, and keeps them complete, with their
   *  text, for the subagents. */
  getOwnedFiles: FileInputHost['getOwnedFiles'];
  /** Offers the subagents the documents that were admitted, of those read before. */
  selectFiles(ids: string[]): void;
  /** Called once the caller's documents are known and before any tool runs. */
  bind(
    run: Pick<RunFileInputs, 'contexts' | 'createdAt' | 'artifactPromises' | 'emitAttachment'>,
  ): RemoteRunFiles;
  close(): Promise<void>;
}

/** What a run uses of the database, beside the agent initializer's own reads. */
export interface RemoteRunDb
  extends Pick<ResolveChatProjectContextDeps, 'getProjectFiles'>,
    Pick<LoadSkillStatesParams, 'getUserById'>,
    Pick<CheckAccessParams, 'getRoleByName'>,
    Pick<UserMethods, 'isSubagentOwnerAdmissible'>,
    Pick<MessageMethods, 'addToolRating' | 'findStartNotes'>,
    Pick<ConversationMethods, 'claimSessionStart' | 'saveStartNotes'>,
    Pick<FileInputHost, 'getOwnedFiles'>,
    Pick<WebHistoryHost, 'getOwnedFileContents'>,
    Pick<RecordUsageDeps, 'spendTokens' | 'spendStructuredTokens'>,
    Pick<ResponsePersistenceDependencies, 'saveConvo' | 'saveMessage'>,
    Pick<Parameters<typeof loadForegroundResponseHistory>[1], 'getMessages'>,
    Pick<Parameters<typeof announceReply>[0], 'stampConvoLastResponse'>,
    Pick<ResponsePricing, 'getValueKey'>,
    PricingFns,
    ProjectGrantDeps {
  getConvo(
    ...args: [
      ...Parameters<ResolveChatProjectContextDeps['getConvo']>,
      options?: { contextAnchor?: boolean },
    ]
  ): ReturnType<ResolveChatProjectContextDeps['getConvo']>;
  recordItemUsage?: UsageWriter;
  bulkInsertTransactions: BulkWriteDeps['insertMany'];
  updateBalance: BulkWriteDeps['updateBalance'];
  readAdmittedConvoCodeEnvironmentDecision(
    userId: string,
    conversationId: string,
  ): ReturnType<Parameters<typeof resolveAdmittedCodeEnvironmentDecision>[0]['readDecision']>;
}

/**
 * The same for every run, created once when the server loads.
 *
 * Both agent lookups treat an agent copied from the Marketplace and taken down since as not
 * found. The plain database lookup is left out on purpose, so that no step of a run can use it.
 */
export interface RemoteAgentDeps
  extends Pick<DiscoverConnectedAgentsDeps, 'getAgent'>,
    Pick<RemoteSubagentsDeps<RemoteToolContext>, 'getVersionedAgent' | 'getAppConfig'>,
    Pick<
      SkillAccessDeps<SkillId>,
      | 'findAccessibleResources'
      | 'findPluginSkillIds'
      | 'findPluginServers'
      | 'withDeploymentSkillIds'
    >,
    Pick<FileInputHost, 'getStrategyFunctions'>,
    GetRemoteAgentPermissionsDeps {
  db: RemoteRunDb;
  /** The agent initializer's own reads, skills aside. */
  initializerDb: Omit<InitializeAgentDbMethods, keyof SkillMethods>;
  getSkillMethods(): SkillMethods;
  /** What the skill tools use when the model calls one. */
  getSkillToolDeps(): SkillHost & Partial<ToolExecuteOptions>;
  /** Where the processes meet about an MCP call that one of them keeps open for an answer. */
  getKeptCalls(): KeptCallFlows;
  buildAgentToolContext(params: { agent: Agent; config: InitializedAgent }): RemoteToolContext;
  /** Whether the deployment, the caller's role and the caller's own setting allow memories. */
  resolveMemoryAvailability(params: {
    enabledCapabilities: ReadonlySet<string>;
    memoryConfig: AppConfig['memory'];
    user: AgentExecutionContext['user'];
    getRoleByName: CheckAccessParams['getRoleByName'];
  }): boolean | Promise<boolean>;
  getLinkedInstructionsResolver(): NonNullable<InitializeAgentParams['resolveLinkedInstructions']>;
  getTokenConfigStore(): TokenConfigStore | undefined;
  getMCPManager(): OpenAIRunContextParams['mcpManager'];
  /** The key for the private text a run stores encrypted. */
  getOwnerText: OwnerTextFactory;
  /** The key that hides who used an item in the usage records. */
  getUsageKey(): string | Buffer | undefined;
  agentLogHandler: EventHandler;
  /** Names the model, provider and agent a model call's usage belongs to. */
  contextualizeModelUsage(
    usage: UsageMetadata,
    metadata?: Record<string, unknown>,
    agentContext?: ReturnType<StandardGraph['getAgentContext']>,
  ): UsageMetadata;
}

/**
 * What one run may use on behalf of its authenticated caller. Ingress binds it to the request,
 * so a run needs neither the request nor the response.
 */
export interface RemoteAgentServices
  extends Pick<
    AgentExecutionContext,
    'user' | 'appConfig' | 'conversationCreatedAt' | 'resolvedConversation' | 'chatProjectContext'
  > {
  /** The tenant the caller was authenticated for, which the user's own record may not name. */
  readonly tenantId?: string;
  /** The personal API key the run was started with, if any. */
  readonly keyId?: string;
  /** The proxy that model calls go through. */
  readonly proxy?: string;
  readonly sdkModelHost?: Parameters<typeof createRun>[0]['sdkModelHost'];
  /** What the person allowed for later calls of a tool. */
  readonly toolApprovals: NonNullable<Parameters<typeof createRun>[0]['toolApprovalStorage']>;
  /** The files an agent that runs on a registered SDK worker may read, if its worker may. */
  openSdkFiles(agent: Pick<Agent, 'sdk_runtime'>): RemoteSdkFileTurn | undefined;
  /** The files the agent shares with its subagents, if it and the deployment let it. */
  openRunFiles(agent: Pick<Agent, 'subagents'>): RemoteRunFileTurn | undefined;
  /** Whether the conversation was looked up at all, which its value alone does not tell. */
  readonly hasResolvedConversation: boolean;
  /** What the conversation writes of this turn read: the caller, retention and project. */
  readonly turn: ResponseStageInput['request'];
  publish(facts: RemoteTurnFacts): void;
  /** The generated title of the conversation a Responses turn starts. Nothing when titles are off
   *  or the host generates none: the conversation is then named after its agent. */
  prepareTitle?(params: ResponseTitleParams): ResponseTitle | undefined;

  openRecord(run: Parameters<KeyRunRecorder['open']>[1]): ReturnType<KeyRunRecorder['open']>;
  readonly balance: {
    admit(params: AgentRunAdmission): Promise<BalanceReservation | undefined>;
    takeDecision(): Promise<BalanceReservation | undefined>;
  };

  prepareGrant(params: Pick<KeyInput, 'executionContext' | 'signal'>): Promise<void>;
  isGranted(): boolean;
  isTemporary(): boolean;
  resolveMCPStrict(): Promise<boolean>;
  checkMCPLoad(): ReturnType<typeof checkMCPLoad>;
  resolveToolRoleGrants(): Promise<ToolRoleGrants>;
  canCreateSkill(): Promise<boolean>;
  /** Loads the skills that this turn and earlier turns use, as far as the caller may still see
   *  them, and puts their bundled files where code runs. */
  primeSkills(
    params: Pick<
      PrimeInvokedSkillsForProfilesDeps,
      | 'payload'
      | 'signal'
      | 'skillNames'
      | 'resolvedSkills'
      | 'agentId'
      | 'accessibleSkillIds'
      | 'scopes'
      | 'executionProfiles'
    >,
  ): ReturnType<typeof primeInvokedSkillsForProfiles>;
  /** Starts the sandboxes that the agents' code runs in, while the model writes. */
  prewarmCode(params: Omit<Parameters<typeof maybePrewarmCodeSandbox>[0], 'req'>): void;
  getEndpointModels: RemoteHandoffParams['getEndpointModels'];
  /** The agent's model parameters with those its caller asks for and may change; nothing when all
   *  of the agent's own stay. */
  resolveParameters(
    params: Parameters<typeof resolveCallerParameters>[0],
  ): ReturnType<typeof resolveCallerParameters>;
  getConfigServers(): Promise<Record<string, ParsedServerConfig> | undefined>;

  loadToolDefinitions(
    params: RemoteToolDefinitionsParams,
  ): ReturnType<NonNullable<InitializeAgentParams['loadTools']>>;
  loadTools(params: RemoteToolExecutionParams): Promise<LoadedTools>;
  enrichTools(params: { result: LoadedTools; ctx: object }): LoadedTools;
  provisionFiles(params: GeneratedFileQueueDeps): NonNullable<ToolExecuteOptions['provisionFiles']>;

  discoverConnectedAgents(
    params: WithoutHttp<RemoteHandoffParams>,
    deps: RemoteHandoffDeps,
  ): Promise<DiscoverConnectedAgentsResult>;
  resolveSubagents<TContext>(
    params: WithoutHttp<RemoteSubagentsParams<TContext>>,
    deps: RemoteSubagentsDeps<TContext>,
  ): Promise<RemoteRunAgents<TContext>>;
  buildScopedContext(
    params: WithoutHttp<Parameters<typeof buildAgentScopedContext>[0]>,
  ): ReturnType<typeof buildAgentScopedContext>;
  openMemories(
    params: WithoutHttp<Parameters<typeof openRemoteMemories>[0]>,
  ): ReturnType<typeof openRemoteMemories>;
  /** Plans what a turn of a stored conversation tells the model, as web chat does. */
  openTurnContext(
    params: WithoutHttp<Parameters<typeof openRunContext>[0]>,
  ): ReturnType<typeof openRunContext>;
  applyContext(
    apply: PreparedOpenAIRunPrompt['applyContext'],
    params: WithoutHttp<OpenAIRunContextParams>,
    deps?: OpenAIRunContextDeps,
  ): Promise<void>;
  files(host: WithoutHttp<FileInputHost>): FileInputHost;
}

/** The answer of one protocol. A run's every reply, refusals included, goes through it. */
interface RemoteOutput<Writer extends OpenAIWriter> {
  readonly writer: Writer;
  /** Sends the headers of an event stream. */
  beginStream(): void;
  /**
   * Answers with an error. Throws once an answer was sent, as a background run's was before its
   * model starts: the error is then the only thing that ends the run as failed.
   */
  error(status: number, message: string, type?: string, code?: string, cause?: unknown): void;
  /** Called by the run's own tools and, for a provider's, by the graph. */
  toolEnd(options: RemoteToolEndOptions): ToolEndCallback & GraphToolEndCallback;
  /** Reports a file that a subagent published, where `toolEnd` reports the files of a tool. */
  attachments(
    options?: Pick<RemoteToolEndOptions, 'streamId' | 'jobCreatedAt'>,
  ): RunFileInputs['emitAttachment'];
  summarization(streaming: boolean): Parameters<typeof createRun>[0]['customHandlers'];
}

export interface RemoteChatOutput extends RemoteOutput<OpenAIWriter> {
  readonly connection: AgentExecutionConnection;
  end(): void;
  json(body: ChatCompletionResponse | undefined): void;
  /** Answers a run that failed. Once its stream is open, the answer is an error object in it
   *  that carries `message`. A run that is `spent` has used its model, so it must not be repeated. */
  executionError(error: unknown, message: string, spent: boolean): void;
  /** The projection behind both wire modes and the stored copy. */
  createCompletion(
    options: Omit<
      Parameters<typeof createChatCompletionOutput>[0],
      'req' | 'writer' | 'storage' | 'keyId'
    >,
  ): ReturnType<typeof createChatCompletionOutput>;
}

type ResponseTransport = ResponseStageInput['transport'];

export interface RemoteResponsesOutput extends RemoteOutput<StreamHandlerConfig['res']> {
  /** The sender's text on a channel run, undefined for ordinary API calls. */
  channelMessage?: () => Promise<string | undefined>;
  /** Answers a run that failed with `message`, through `fail` once its stream is open. A run that
   *  is `spent` has used its model, so it must not be repeated. */
  executionError(
    error: unknown,
    message: string,
    spent: boolean,
    fail?: (failure: ResponseStreamFailure) => void,
  ): void;
  /** Ends what a background worker was to finish, when its run is refused before it starts. */
  retire(): Promise<void>;
  /** Also answers a background worker, before its run starts. */
  createRuntime(
    options: Pick<
      Parameters<typeof createResponseExecutionRuntime>[2],
      'generateResponseId' | 'describeFailure' | 'failureReason'
    >,
  ): ResponseExecutionRuntime;
  /** The tool end callback of a stream, which reports attachments as events of this protocol. */
  streamToolEnd(
    options: RemoteToolEndOptions & { tracker: ResponseTracker },
  ): ReturnType<RemoteChatOutput['toolEnd']>;
  /** `attachments` of a stream, as events of this protocol. */
  streamAttachments(options: {
    tracker: ResponseTracker;
    runId: string;
    conversationId: string;
  }): RunFileInputs['emitAttachment'];
  /** Where the finished response goes: the open stream, or one JSON body. */
  transport(
    stream?: Pick<Extract<ResponseTransport, { type: 'stream' }>, 'finalize' | 'fail'>,
  ): ResponseTransport;
}

export interface RemoteAgentHost<Output extends RemoteChatOutput | RemoteResponsesOutput> {
  services: RemoteAgentServices;
  output: Output;
}
