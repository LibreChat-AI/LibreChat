import type {
  ProductTrackingContext,
  ProductTracker,
  TProductTrackingPolicy,
  ServerProductFact,
  CodeApprovalMode,
  CodeEnvironmentMode,
  CodeWorkspaceSelection,
  TFile,
  TEndpointOption,
  TReasoningOverride,
  Agents,
} from 'librechat-data-provider';
import type { IUser, AppConfig, UserRecord, IConversation } from '@librechat/data-schemas';
import type { Request } from 'express';
import type { ResolvedChatProjectContext } from '../projects/context';
import type { HistoryBranch } from '../messages/history';

/**
 * LibreChat-specific request body type that extends Express Request body
 * (have to use type alias because you can't extend indexed access types like Request['body'])
 */
export type RequestBody = {
  /** Server-assigned MCP tool owner; overwrite browser input at tool construction and invocation. */
  agentId?: string;
  messageId?: string;
  fileTokenLimit?: number;
  conversationId?: string;
  parentMessageId?: string;
  overrideParentMessageId?: string;
  responseMessageId?: string;
  endpoint?: string;
  endpointType?: string;
  model?: string;
  imageDetail?: Agents.ImageDetail;
  key?: string;
  /** Browser-requested temporary chat; read through `isTemporaryTurn`, which also applies forced retention. */
  isTemporary?: boolean;
  /** Manual compaction: the turn summarizes the branch and submits no user message. */
  compact?: boolean;
  chatProjectId?: string | null;
  endpointOption?: Partial<TEndpointOption>;
  reasoningOverride?: TReasoningOverride;
  /** Browser IANA timezone used to resolve local-time prompt variables (e.g. `{{current_datetime}}`). */
  timezone?: string;
  codeApprovalMode?: CodeApprovalMode;
  /** Epoch ms of `codeApprovalMode`, for a turn the server starts later than that. */
  codeApprovalModeSentAt?: number;
  codeEnvironmentMode?: CodeEnvironmentMode;
  codeWorkspaces?: CodeWorkspaceSelection[];
  /** On a resume: the pending action it decides, and the generation the browser saw it in. */
  actionId?: string;
  generationCreatedAt?: number;
};

/** The authenticated caller as plain data. A request's `user` document satisfies it. */
export type RequestUser = UserRecord & { id: string };

export type ServerRequest = Request<unknown, unknown, RequestBody> & {
  /** Untrusted browser correlation; never use this context for authorization. */
  productTrackingContext?: ProductTrackingContext;
  /** Set by `createProductTrackingMiddleware`; builds the event and passes it to the host sink. */
  productTracker?: ProductTracker<ServerProductFact>;
  /** Deployment policy captured at server startup, independent of user config. Enabled only
   * when the deployment enables tracking and the host supplies a sink. */
  productTracking?: Readonly<TProductTrackingPolicy>;
  user?: IUser;
  config?: AppConfig;
  auditFailClosed?: boolean;
  /** Server-captured generation start time used to anchor dynamic prompt variables. */
  turnStartedAt?: number;
  /** Server-captured original conversation creation timestamp. */
  conversationCreatedAt?: string;
  /** Conversation read by request middleware (`null` = looked up, absent), reused by the
   *  subagent guard, agent initialization, and the first save instead of re-reading it. */
  resolvedConversation?: Partial<IConversation> | null;
  /** One-shot query hint from the branch walked for reasoning inheritance. */
  historyBranch?: HistoryBranch;
  /** Authoritative server-only project context for the current turn. */
  chatProjectContext?: ResolvedChatProjectContext | null;
  /** Metadata-only project files hydrated once per request. */
  chatProjectFiles?: TFile[];
  /** Request-scoped in-flight project-context resource hydration. */
  chatProjectContextResourcesPromise?: Promise<ResolvedChatProjectContext>;
  /** Request-scoped in-flight hydration shared by connected graph agents. */
  chatProjectFilesPromise?: Promise<TFile[]>;
  /** Internal opt-in marker for conversation graph agent initialization. */
  chatProjectContextEnabled?: boolean;
  /** Subagents that run on their parent's attached machine this turn, keyed by saved agent ID.
   *  Derived per request from the sealed decision and never persisted. */
  codeWorkspaceInheritance?: ReadonlyMap<string, string>;
  authStrategy?: string;
  /** Browser's explicit approval choice, separate from the replayed checkpoint fields. */
  requestedResumeCodeApprovalMode?: unknown;
  /** Trusted snapshot used to keep a request-scoped override out of saved conversation defaults. */
  reasoningOverrideBase?: {
    key: TReasoningOverride['key'];
    hadValue: boolean;
    value?: unknown;
    thinkingHadValue?: boolean;
    thinkingValue?: unknown;
  };
};
