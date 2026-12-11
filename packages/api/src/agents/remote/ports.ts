import type { Agent, ResourceType, TAttachment } from 'librechat-data-provider';
import type {
  createGeneratedFileQueue,
  createProvisionFilesCallback,
} from '~/files/provision/callback';
import type {
  ResponseExecutionRuntime,
  createResponseExecutionRuntime,
} from '../responses/runtime';
import type { ChatCompletionResponse, OpenAIResponseContext } from '../openai/types';
import type { AgentExecutionConnection, ExecuteAgentRunParams } from './host';
import type { ForegroundResponseFailure } from '../responses/foreground';
import type { createRemoteSdkFileTurn } from '../remoteSdk/attachments';
import type { resolveToolRoleGrants } from '~/tools/rolePermissions';
import type { TurnConversationRequest } from '~/conversations/save';
import type { DiscoverConnectedAgentsParams } from '../discovery';
import type { messagesTransport } from '../anthropic/transport';
import type { ResponseTracker } from '../responses/handlers';
import type { RemoteAgentFileServices } from './documents';
import type { RemoteAgentGrantServices } from './grants';
import type { AgentExecutionContext } from '../runtime';
import type { OpenAIWriter } from '../openai/handlers';
import type { RemoteAgentToolServices } from './tools';
import type { InitializedAgent } from '../initialize';
import type { ToolExecuteOptions } from '../handlers';
import type { ParsedServerConfig } from '~/mcp/types';
import type { AgentRunEnvelope } from '../envelope';
import type { Response } from '../responses/types';
import type { RecordUsageResult } from '../usage';
import type { createRun } from '../run';

type Provision = Parameters<typeof createProvisionFilesCallback>[0];
type ProvisionOptions = Pick<
  Provision,
  'agentToolContexts' | 'resolvePrimaryAgentId' | 'resolveExecutionContext'
>;
type RoleGrants = Parameters<typeof resolveToolRoleGrants>[0];
type ArtifactOptions = {
  artifactPromises: Promise<TAttachment | null>[];
  queueGeneratedFile: ReturnType<typeof createGeneratedFileQueue>;
};
type LoadedTools = Awaited<ReturnType<ToolExecuteOptions['loadTools']>>;
export type RemoteToolExecutionInput = Pick<
  InitializedAgent,
  | 'toolRegistry'
  | 'backgroundToolNames'
  | 'intentToolNames'
  | 'mcpAvailableTools'
  | 'requestScopedConnections'
  | 'userMCPAuthMap'
  | 'tool_resources'
  | 'actionsEnabled'
  | 'accessibleMcpServerNames'
> & {
  agent: Agent;
  agentResourceType: ResourceType.REMOTE_AGENT;
  toolNames: string[];
  signal?: AbortSignal;
  conversationId: string;
  unattended: boolean;
  requestBody: AgentExecutionContext['requestBody'];
  callerCapabilityProjection?: Parameters<ToolExecuteOptions['loadTools']>[3];
};

/** Trusted deployment capabilities. Incoming protocol payloads never implement these operations. */
export interface RemoteAgentServices
  extends Pick<
      AgentExecutionContext,
      'appConfig' | 'conversationCreatedAt' | 'resolvedConversation' | 'chatProjectContext'
    >,
    Pick<RemoteAgentGrantServices, 'prepareGrant' | 'narrowTools' | 'isGranted'>,
    RemoteAgentFileServices,
    RemoteAgentToolServices<RemoteToolExecutionInput, LoadedTools> {
  user: NonNullable<AgentExecutionContext['user']>;
  keyId?: string | null;
  prepareSdkFileTurn?: (
    agent: Pick<Agent, 'sdk_runtime'>,
    principal: AgentRunEnvelope['principal'],
  ) => ReturnType<typeof createRemoteSdkFileTurn>;
  sdkModelHost?: Parameters<typeof createRun>[0]['sdkModelHost'];
  publishAdmitted: (
    runtime: AgentExecutionContext,
    conversation: AgentExecutionContext['resolvedConversation'],
  ) => void;
  publishWorkspaceInheritance: (inheritance: ReadonlyMap<string, string>) => void;
  persistenceContext: () => TurnConversationRequest;
  getEndpointModels: DiscoverConnectedAgentsParams['getEndpointModels'];
  resolveToolRoleGrants: (
    getRoleByName: RoleGrants['getRoleByName'],
  ) => ReturnType<typeof resolveToolRoleGrants>;
  canCreateSkill: () => Promise<boolean>;
  isTemporary: () => boolean;
  enrichTools: (options: { result: LoadedTools; ctx: object }) => LoadedTools;
  provisionFiles: (options: ProvisionOptions) => NonNullable<ToolExecuteOptions['provisionFiles']>;
  toolEnd: (
    options: ArtifactOptions & { streamId: string | null; jobCreatedAt?: number },
  ) => NonNullable<ToolExecuteOptions['toolEndCallback']>;
  responseToolEnd: (
    options: ArtifactOptions & { tracker: ResponseTracker },
  ) => NonNullable<ToolExecuteOptions['toolEndCallback']>;
  summarizationHandlers: (stream: boolean) => Parameters<typeof createRun>[0]['customHandlers'];
  getConfigServers: () => Promise<Record<string, ParsedServerConfig> | undefined>;
  release?: () => Promise<void>;
}

export interface RemoteAgentLifecycle
  extends Pick<
    ExecuteAgentRunParams<unknown>,
    'onEnrolled' | 'onProviderStarted' | 'afterSettle' | 'captureTerminalOutcome'
  > {
  /** Host-selected Chat run identity. Responses receives its identity from its execution runtime. */
  runId?: string;
  /** Trusted trace fields and model observers. Ingress policy callbacks always run first. */
  trace?: {
    context?: Pick<
      NonNullable<Parameters<typeof createRun>[0]['traceContext']>,
      'modelLabel' | 'spec' | 'endpointType'
    >;
    callbacks?: Parameters<typeof createRun>[0]['modelCallbacks'];
  };
  onUsageRecorded?: (
    usage: RecordUsageResult & { runId: string; conversationId: string; userId: string },
  ) => void;
}

interface Output<Body> {
  writer: OpenAIWriter;
  json: (value: Body) => void;
  beginStream: () => void;
  end: () => void;
  error: (status: number, message: string, type: string, code?: string | null) => void;
}

export interface RemoteChatOutput extends Output<ChatCompletionResponse> {
  connection?: AgentExecutionConnection;
  executionError: (
    error: unknown,
    context: OpenAIResponseContext,
    config: AgentExecutionContext['appConfig'],
  ) => void;
}

export interface RemoteResponsesOutput extends Output<Response> {
  messages?: ReturnType<typeof messagesTransport>;
  fail: (failure: ForegroundResponseFailure) => void;
  executionError: (error: unknown, config: AgentExecutionContext['appConfig']) => void;
  createRuntime: (
    options: Parameters<typeof createResponseExecutionRuntime>[2],
  ) => ResponseExecutionRuntime;
}

export interface RemoteAgentHost<Output extends RemoteChatOutput | RemoteResponsesOutput> {
  services: RemoteAgentServices;
  output: Output;
  lifecycle?: RemoteAgentLifecycle;
}
