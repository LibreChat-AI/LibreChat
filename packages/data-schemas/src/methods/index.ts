import type { FixedScheduleWrites } from './fixedSchedule';
import type { AgentKeyRunMethods } from './agentKeyRun';
import type { RunBudgetMethods } from './runBudget';
import { createPermissionPrincipalMethods, type PermissionPrincipalStorage } from './provisioning';
import { createAgentKeyRunMethods } from './agentKeyRun';
import { createPlaygroundMethods } from './playground';
import { createRunBudgetMethods } from './runBudget';
import { settleWrites } from '~/utils/writes';
export type {
  PermissionPrincipalStorage,
  PermissionPrincipalChange,
  PermissionPrincipalRecord,
  PermissionPrincipalData,
} from './provisioning';
import { runAfterTransaction } from '~/utils/postCommit';
export type { ResponseTurnWrites } from './responseTurn';
export type { CreatePendingSkillRevisionInput, CreateSkillSuggestionInput } from './skillRevision';
import type { ChannelStorageConfig } from 'librechat-data-provider';
import { createSubagentContentMethods, type SubagentContentMethods } from './subagentContent';
export type {
  SubagentContentScope,
  SubagentContentHead,
  SubagentContentBatch,
  SubagentContentMethods,
  SubagentContentAppendResult,
} from './subagentContent';
import type { ToolApprovalGrantStorage } from 'librechat-data-provider';
import type { ClearFileCodeEnvRefsParams } from '~/types/file';
import type { FileStorageMethods } from './fileStorage';
import { createToolApprovalGrantMethods } from './toolApprovalGrant';
import {
  createIntegrationAccountMethods,
  type IntegrationAccountMethods,
} from './integrationAccount';
import type { SessionReadStorage } from './sessionReads';
import { createSessionReadMethods } from './sessionReads';

export {
  createScheduleMCPConsentStorage,
  createAgentKeyMCPConsentStorage,
  createSubscriptionGrantStorage,
} from './runGrant';
export type {
  RunGrantStorage,
  RunGrantSnapshot,
  ScheduleMCPConsentStorage,
  ScheduleConsentSnapshot,
  OwnedRunGrant,
  SubscriptionGrantStorage,
} from './runGrant';
import type {
  FileMethods,
  FileOwnerScope,
  ClearFileEmbeddingsParams,
  FileEmbeddingRecovery,
  AvailableProjectFileRecord,
  AvailableProjectFilesOptions,
  AvailableProjectFilesResult,
  ProjectFileRecord,
  OwnedFileRecord,
  ProjectFilesOptions,
} from './file';
import type { RoleMethods, RoleDeps } from './role';
import {
  createOpenIDRefreshFlightMethods,
  type OpenIDRefreshFlightMethods,
} from './openidRefreshFlight';
import { createResourceLockMethods, type ResourceLockMethods } from './resourceLock';
import { createSkillSharingMethods, type SkillSharingMethods } from './skillSharing';
import { createProcessPresenceMethods, type ProcessPresenceMethods } from './processPresence';
import { createHealthMethods, type HealthMethods } from './health';
export type { ProcessPresenceMethods };
export type { HealthMethods };
export {
  createMCPAuthorizationFenceRetryStorage,
  type MCPAuthorizationFenceRetryStorage,
} from './mcpAuthorizationFenceRetry';
import {
  createRefreshTokenBridgeMethods,
  type RefreshTokenBridgeMethods,
} from './refreshTokenBridge';
import {
  createSessionMethods,
  REFRESH_TOKEN_ROTATED,
  DEFAULT_REFRESH_TOKEN_EXPIRY,
  type SessionMethods,
} from './session';
import { createUserTextKeyMethods, type UserTextKeyMethods } from './textKey';
import { createPasskeyMethods, type PasskeyMethods } from './passkey';
import {
  createUserMethods,
  UserNotDeletedError,
  DEFAULT_SESSION_EXPIRY,
  type UserMethods,
} from './user';
import { createTokenMethods, type TokenMethods } from './token';
import { createTokenListMethods, type TokenListMethods } from './tokenList';
import { createRoleMethods, RoleConflictError, RoleDeletionError } from './role';
import { createKeyMethods, type KeyDeps, type KeyMethods } from './key';
import { createFileStorageMethods } from './fileStorage';
import { createFileMethods } from './file';
export { createFileStorageMethods } from './fileStorage';
export type { FileClaims, FileClaimsQuery } from './fileStorage';
export type { ArtifactLinkBasis, LinkPublisher } from './exhibit/link';
export type { ServedArtifact, ServedArtifactKey, ServedArtifactFile } from './exhibit/serve';
/* Memories */
import { createMemoryMethods, type MemoryMethods } from './memory';
/* Tool Favorites */
import {
  createToolFavoriteMethods,
  MAX_TOOL_FAVORITES,
  type ToolFavoriteMethods,
} from './favorite';
/* Agent Categories */
import { createAgentCategoryMethods, type AgentCategoryMethods } from './agentCategory';
/* Agent API Keys */
import { createAgentApiKeyMethods, type AgentApiKeyMethods } from './agentApiKey';
import { createAgentChannelMethods, type AgentChannelMethods } from './channel';
export { createChannelIdentityStorage } from './channelIdentity';
export type { ChannelIdentityStorage, WorkspaceIdentityLookup } from './channelIdentity';
export type { AgentChannelDeletionResult } from './channel';
export type { ChannelIdentityPendingPrompt, ChannelIdentityRecord } from '~/models/channelIdentity';
export {
  createChannelFeedbackStorage,
  ChannelFeedbackAuthorityError,
  CHANNEL_FEEDBACK_VOTE_SLOTS_HARD_MAX,
  CHANNEL_FEEDBACK_RECEIPT_RETENTION_MS,
  channelFeedbackReactionIdentity,
  isLaterChannelFeedbackEvent,
} from './channelFeedback';
export type { ChannelFeedbackStorage, ChannelFeedbackReplySource } from './channelFeedback';
export type { ChannelFeedbackEventRecord, ChannelFeedbackLedger } from '~/models/channelFeedback';
export {
  createChannelRunStorage,
  ChannelRunConflict,
  buildChannelResponseInput,
  channelResponseInputsEqual,
} from './channelRun';
export { createChannelSummaryStorage, CHANNEL_SUMMARY_MAX_PRIOR_ROWS } from './channelSummary';
export type {
  ChannelSummaryStorage,
  ChannelSummaryScope,
  ChannelSummaryRow,
} from './channelSummary';
export type {
  AgentKeyRunIdentity,
  AgentKeyRunEnd,
  AgentKeyRunMethods,
  ProcessKeyRun,
} from './agentKeyRun';
export type {
  ChannelRunStorage,
  ChannelExecutionContext,
  ChannelInboundFileLimits,
  ChannelInboundFileOutcome,
  ChannelRunEnrollment,
  ChannelLaneScope,
  ChannelRunRecord,
  ChannelRunInboundFiles,
  ChannelLaneRecord,
} from './channelRun';
/* MCP Servers */
import { createMCPServerMethods, type MCPServerMethods } from './mcpServer';
import { createCodeEnvironmentMethods, type CodeEnvironmentMethods } from './codeEnvironment';
/* Plugin Auth */
import { createPluginAuthMethods, type PluginAuthMethods } from './pluginAuth';
import { createAgentSecretMethods, type AgentSecretMethods } from './agentSecret';
/* Permissions */
import { createAccessRoleMethods, type AccessRoleMethods } from './accessRole';
import { createUserGroupMethods, type UserGroupMethods, type UserGroupDeps } from './userGroup';
import {
  createAclEntryMethods,
  permissionBitSupersets,
  PERM_BITS_WRITE_ATTEMPTS,
  type AclEntryMethods,
} from './aclEntry';
import { createSystemGrantMethods, type SystemGrantMethods } from './systemGrant';
import {
  createAuditLogMethods,
  AUDIT_SCHEMA_VERSION,
  MAX_AUDIT_EXPORT_ROWS,
  MAX_AUDIT_LOG_LIMIT,
  MAX_AUDIT_VERIFY_ROWS,
  type AuditLogMethods,
} from './auditLog';
import {
  createShareMethods,
  type ShareMethods,
  type ChooseSharedArtifacts,
  type SharedLinkAccessRecord,
} from './share';
/* Tier 1 — Simple CRUD */
import { createActionMethods, type ActionMethods } from './action';
import { createHandoffMethods, type HandoffMethods } from './handoff';
import { createLegacyMethods, type LegacyMethods } from './legacy';
import { createBannerMethods, type BannerMethods } from './banner';
import { createToolCallMethods, type ToolCallMethods } from './toolCall';
import { createCategoriesMethods, type CategoriesMethods } from './categories';
import { createPresetMethods, type PresetMethods } from './preset';
/* Tier 2 — Moderate (service deps injected) */
import { createConversationTagMethods, type ConversationTagMethods } from './conversationTag';
import { createConversationImportMethods, type ConversationImportMethods } from './import';
import {
  createMessageMethods,
  CLIENT_MESSAGE_SELECT,
  SUBAGENT_TRANSCRIPT_SOURCE_BYTE_LIMIT,
  type MessageMethods,
  type ParentSubagentTaskRecord,
  type SubagentThreadViewMessageRecord,
  type SubagentTaskResultClaim,
  type BackgroundToolResultClaim,
  type BackgroundToolResultRecord,
  type ConversationTraceRefs,
  type SampledTraceMessage,
} from './message';
import {
  createConversationMethods,
  type AgentEventActorReconciliationStorageMetrics,
  type ConversationMethods,
  type ParentSubagentThreadRecord,
} from './conversation';
import { createChatProjectMethods, type ChatProjectMethods } from './chatProject';
import { createChatProjectAccessMethods } from './chatProjectAccess';
import { createChatProjectOwnerMethods } from './chatProjectOwner';
import { createProjectChatMethods, type ProjectChatMethods } from './projectChats';
import type { ChatProjectAccessMethods } from './chatProjectAccess';
import type { ChatProjectOwnerMethods } from './chatProjectOwner';
import { createConversationMetadataMethods } from './conversationMetadata';
import type { ConversationMetadataMethods } from './conversationMetadata';
export type {
  AssignConversationToProjectResult,
  ChatProjectSortBy,
  ChatProjectSortDirection,
  CreateChatProjectInput,
  DeleteChatProjectResult,
  ListChatProjectsOptions,
  ListChatProjectsResult,
  UpdateChatProjectInput,
} from './chatProject';
/* Tier 3 — Complex (heavier injection) */
import {
  createTxMethods,
  getEndpointTokenConfigEntry,
  type TxMethods,
  type TxDeps,
  tokenValues,
  cacheTokenValues,
  premiumTokenValues,
  defaultRate,
} from './tx';
import { createRunStorageMethods, type RunStorageMethods } from './runStorage';
import { createTransactionMethods, type ChargeDeps, type TransactionMethods } from './transaction';
import { createSpendTokensMethods, type SpendTokensMethods } from './spendTokens';
import {
  createPromptMethods,
  type PromptMethods,
  type PromptDeps,
  type PromptGroupListParams,
} from './prompt';
import {
  createSkillMethods,
  partitionIssues,
  validateSkillName,
  validateSkillBody,
  validateRelativePath,
  PACKAGE_PATH_CHARS,
  validateSkillFrontmatter,
  getCanonicalSkillFrontmatterKey,
  normalizeSkillFrontmatterKeys,
  validateSkillDescription,
  deriveStructuredFrontmatterFields,
  inferSkillFileCategory,
  filterExistingSkillIds,
  type SkillMethods,
  type SkillDeps,
  type CreateSkillInput,
  type CreateSkillResult,
  type UpdateSkillInput,
  type UpsertSkillFileInput,
  type ListSkillsByAccessParams,
  type ListSkillsByAccessResult,
  type UpdateSkillResult,
  type ValidationIssue,
  type DeleteSkillCleanupStep,
  type DeleteSkillResult,
} from './skill';
import {
  createScheduleMethods,
  type ScheduleMethods,
  type UpdateScheduleOptions,
} from './schedule';
import {
  createAgentQueuedTurnMethods,
  AgentQueuedTurnCapacityError,
  AgentQueuedTurnConflictError,
  AgentQueuedTurnFilesUnavailableError,
  AgentQueuedTurnLaneRetiredError,
  type AgentQueuedTurnMethods,
} from './queuedTurn';
import {
  createAgentTriggerDeliveryMethods,
  AgentTriggerDeliveryConflictError,
  recordAgentEventActorReceiptMetric,
  setAgentEventActorReceiptMetricObserver,
  type AgentTriggerDeliveryMethods,
  type AgentTriggerProducerLeaseStatus,
  type AgentEventActorReceiptMetric,
  type AgentEventActorReceiptStorageMetrics,
  type AgentEventItemDelivery,
} from './triggerDelivery';
import { createSkillSyncMethods, type SkillSyncMethods } from './skillSync';
import { createListingMethods, type ListingMethods } from './listing';
import { createListingModerationMethods, type ListingModerationMethods } from './listingModeration';
import { createListingBrowseMethods, type ListingBrowseMethods } from './listingBrowse';
import { createListingInstallMethods, type ListingInstallMethods } from './listingInstall';
import { createSkillLifecycleMethods, type SkillLifecycleMethods } from './skillLifecycle';
import {
  createSkillRevisionMethods,
  type SkillRevisionMethods,
  type SkillSuggestionOutcome,
} from './skillRevision';
import { createExhibitMethods, type ExhibitMethods } from './exhibit';
import { createPluginMethods, type PluginMethods, type PluginToPrune } from './plugin';
import type {
  SkillSyncStatusInput,
  SkillSyncCredentialSummary,
  UpsertSkillSyncCredentialInput,
} from './skillSync';
/* Tier 5 — Agent */
import {
  createAgentMethods,
  type AgentMethods,
  type AgentDeps,
  type AgentGraphNode,
  type AgentPluginSource,
  type AgentGraphAccess,
  type AgentGraphAccessContext,
} from './agent';
/* Config */
import { createConfigMethods, type ConfigMethods } from './config';
import { createPrincipalMethods, type PrincipalMethods } from './principal';
import {
  createMCPAuthorityMethods,
  MCPAuthorityProofError,
  MAX_MCP_AUTHORITY_TARGETS,
  createMCPAuthorityBootRevision,
  createMCPAuthorityConfigSourceRevision,
  createMCPAuthorityCredentialRevision,
  createMCPAuthorityDatabaseSourceRevision,
  digestMCPAuthorityValue,
  type MCPAuthorityMethods,
  type MCPAuthorityMethodHooks,
  type MCPAuthorityConfigSourceDocument,
  type MCPAuthorityCredentialSourceDocument,
} from './mcpAuthority';
/* Insights */
import type { UsageMethods } from './usage';
import { createUsageMethods } from './usage';
import { createInsightsMethods, type InsightsMethods } from './insights';

export {
  runAfterTransaction,
  RoleConflictError,
  RoleDeletionError,
  UserNotDeletedError,
  MCPAuthorityProofError,
  MAX_MCP_AUTHORITY_TARGETS,
  REFRESH_TOKEN_ROTATED,
  DEFAULT_REFRESH_TOKEN_EXPIRY,
  DEFAULT_SESSION_EXPIRY,
  createMCPAuthorityBootRevision,
  createMCPAuthorityConfigSourceRevision,
  createMCPAuthorityCredentialRevision,
  createMCPAuthorityDatabaseSourceRevision,
  digestMCPAuthorityValue,
};
export {
  tokenValues,
  cacheTokenValues,
  premiumTokenValues,
  defaultRate,
  createTxMethods,
  getEndpointTokenConfigEntry,
};
export { permissionBitSupersets, PERM_BITS_WRITE_ATTEMPTS };
export { CLIENT_MESSAGE_SELECT, SUBAGENT_TRANSCRIPT_SOURCE_BYTE_LIMIT };
export {
  partitionIssues,
  validateSkillName,
  validateSkillBody,
  validateRelativePath,
  PACKAGE_PATH_CHARS,
  validateSkillFrontmatter,
  getCanonicalSkillFrontmatterKey,
  normalizeSkillFrontmatterKeys,
  validateSkillDescription,
  deriveStructuredFrontmatterFields,
  inferSkillFileCategory,
  filterExistingSkillIds,
};
export { AUDIT_SCHEMA_VERSION, MAX_AUDIT_EXPORT_ROWS, MAX_AUDIT_LOG_LIMIT, MAX_AUDIT_VERIFY_ROWS };
export { MAX_TOOL_FAVORITES };
export { AgentTriggerDeliveryConflictError };
export type { PromptGroupListParams };
export type { RoleDeletion, RoleDeletionFailure } from './role';
export { AGENT_OWNER_CONTACT_RESOLVED_FIELD, AgentSortCursorError } from './agent';
export { createSkillDeletionPersistenceAdapter } from './skillDeletionAdapter';
export type {
  SkillDeletionRecord,
  SkillUploadIntentRecord,
  SkillDeletionFileRecord,
} from './skillDeletionAdapter';
export {
  AgentQueuedTurnCapacityError,
  AgentQueuedTurnConflictError,
  AgentQueuedTurnFilesUnavailableError,
  AgentQueuedTurnLaneRetiredError,
};

export type AllMethods = {
  withRoleRecovery: (invalidate: (tenantId?: string) => Promise<void>) => RoleMethods;
} & PermissionPrincipalStorage &
  SubagentContentMethods &
  ToolApprovalGrantStorage &
  IntegrationAccountMethods &
  SkillSharingMethods &
  UserMethods &
  SessionMethods &
  TokenMethods &
  TokenListMethods &
  RefreshTokenBridgeMethods &
  OpenIDRefreshFlightMethods &
  RunBudgetMethods &
  AgentKeyRunMethods &
  ResourceLockMethods &
  ProcessPresenceMethods &
  HealthMethods &
  PasskeyMethods &
  UserTextKeyMethods &
  RoleMethods &
  KeyMethods &
  FileMethods &
  FileStorageMethods &
  MemoryMethods &
  ToolFavoriteMethods &
  AgentCategoryMethods &
  AgentApiKeyMethods &
  AgentChannelMethods &
  MCPServerMethods &
  CodeEnvironmentMethods &
  UserGroupMethods &
  AclEntryMethods &
  SystemGrantMethods &
  AuditLogMethods &
  ShareMethods &
  AccessRoleMethods &
  PluginAuthMethods &
  AgentSecretMethods &
  ActionMethods &
  LegacyMethods &
  HandoffMethods &
  BannerMethods &
  ToolCallMethods &
  CategoriesMethods &
  PresetMethods &
  ConversationTagMethods &
  ConversationImportMethods &
  ReturnType<typeof createPlaygroundMethods> &
  MessageMethods &
  ConversationMethods &
  ConversationMetadataMethods &
  ChatProjectMethods &
  ChatProjectOwnerMethods &
  ChatProjectAccessMethods &
  ProjectChatMethods &
  TxMethods &
  TransactionMethods &
  RunStorageMethods &
  SpendTokensMethods &
  PromptMethods &
  SkillMethods &
  SkillSyncMethods &
  SkillLifecycleMethods &
  SkillRevisionMethods &
  PluginMethods &
  ExhibitMethods &
  ListingMethods &
  ListingModerationMethods &
  ListingBrowseMethods &
  ListingInstallMethods &
  AgentTriggerDeliveryMethods &
  AgentQueuedTurnMethods &
  ScheduleMethods &
  AgentMethods &
  ConfigMethods &
  PrincipalMethods &
  MCPAuthorityMethods &
  UsageMethods &
  InsightsMethods &
  SessionReadStorage;

/** Dependencies injected from the api layer into createMethods */
export interface CreateMethodsDeps extends FixedScheduleWrites, KeyDeps, ChargeDeps {
  toolFavorites?: ToolFavoriteMethods;
  getChannelStorageConfig?: () => Promise<Partial<ChannelStorageConfig>>;
  /** Matches a model name to a canonical key. From @librechat/api. */
  matchModelName?: (model: string, endpoint?: string) => string | undefined;
  /** Finds the first key in values whose key is a substring of model. From @librechat/api. */
  findMatchingPattern?: (
    model: string,
    values: Record<string, number | Record<string, number>>,
  ) => string | undefined;
  /** Removes all ACL permissions for a resource. From PermissionService. */
  removeAllPermissions?: (params: { resourceType: string; resourceId: unknown }) => Promise<void>;
  /** Returns a cache store for the given key. From getLogStores. */
  getCache?: RoleDeps['getCache'];
  /** Resolves only the base deployment's aggregate MCP App persistence limit. */
  getMCPAppMessageBudget?: () => Promise<number | undefined>;
  /** Recognizes agent skill IDs supplied by an external, non-database registry. */
  isExternalSkillId?: AgentDeps['isExternalSkillId'];
  /** Whether the deployment serves shared links; omitted means enabled. */
  allowSharedLinks?: boolean;
}

/**
 * Creates all database methods for all collections
 * @param mongoose - Mongoose instance
 * @param deps - Optional dependencies injected from the api layer
 */
export function createMethods(
  mongoose: typeof import('mongoose'),
  deps: CreateMethodsDeps = {},
): AllMethods {
  // Tier 3: tx methods need matchModelName and findMatchingPattern
  const txDeps: TxDeps = {
    matchModelName: deps.matchModelName ?? (() => undefined),
    findMatchingPattern: deps.findMatchingPattern ?? (() => undefined),
  };
  const txMethods = createTxMethods(mongoose, txDeps);

  // Tier 3: transaction methods need tx's getMultiplier/getCacheMultiplier
  const transactionMethods = createTransactionMethods(
    mongoose,
    {
      getMultiplier: txMethods.getMultiplier,
      getCacheMultiplier: txMethods.getCacheMultiplier,
    },
    deps,
  );

  // Tier 3: spendTokens methods need transaction methods
  const spendTokensMethods = createSpendTokensMethods(mongoose, {
    createTransaction: transactionMethods.createTransaction,
    createStructuredTransaction: transactionMethods.createStructuredTransaction,
  });

  const { claimFixedScheduleWrite } = deps;
  const playground = createPlaygroundMethods(mongoose, deps);
  const messageMethods = createMessageMethods(mongoose, {
    claimFixedScheduleWrite,
    readPlaygroundHistory: playground.readPlaygroundHistory,
    readPlaygroundMessage: playground.readPlaygroundMessage,
    getMCPAppMessageBudget: deps.getMCPAppMessageBudget,
  });

  const agentQueuedTurnMethods = createAgentQueuedTurnMethods(mongoose);
  const agentTriggerDeliveryMethods = createAgentTriggerDeliveryMethods(mongoose, {
    releaseBatchProjections: messageMethods.releaseBackgroundToolResultClaims,
    purgeQueuedTurnsForUser: (user) =>
      agentQueuedTurnMethods.deleteAllAgentQueuedTurnsForUser({
        user: typeof user === 'string' ? new mongoose.Types.ObjectId(user) : user,
      }),
  });

  /** Called only once every method exists; the conversation methods are built before the others. */
  const projectAccess = createChatProjectAccessMethods(mongoose, {
    getUserPrincipals: (...args) => userGroupMethods.getUserPrincipals(...args),
    getEffectivePermissionsForResources: (...args) =>
      aclEntryMethods.getEffectivePermissionsForResources(...args),
    findAccessibleResources: (...args) => aclEntryMethods.findAccessibleResources(...args),
  });

  const conversationMethods = createConversationMethods(mongoose, {
    projectAccess,
    allowSharedLinks: deps.allowSharedLinks,
    claimFixedScheduleWrite,
    getMessages: messageMethods.getMessages,
    deleteMessages: messageMethods.deleteMessages,
    searchMessages: messageMethods.searchMessages,
    eraseAgentTriggerDeliveryConversationResults:
      agentTriggerDeliveryMethods.eraseAgentTriggerDeliveryConversationResults,
    prepareAgentTriggerConversationResultErasure:
      agentTriggerDeliveryMethods.prepareAgentTriggerConversationResultErasure,
    deleteAgentQueuedTurns: async (user, conversations) => {
      /** Queued-turn ownership is ObjectId-backed. Conversation methods also
       * support synthetic/non-ObjectId owners in embedded integrations and
       * tests; those owners cannot have queued-turn rows to retire. */
      if (!mongoose.isObjectIdOrHexString(user)) {
        return;
      }
      const owner = new mongoose.Types.ObjectId(user);
      const settledAt = new Date();
      const deliveryKeys = await agentQueuedTurnMethods.prepareAgentQueuedTurnConversationDeletion({
        user: owner,
        targets: conversations,
        settledAt,
      });
      await Promise.all(
        deliveryKeys.map(async (deliveryKey) => {
          const retirement = {
            deliveryKey,
            sourceId: 'agent-queued-turn',
            reason: 'queued_turn_conversation_deleted',
            settledAt,
            /** The source lane is fenced and admission has settled. Queued-turn
             * deliveries need not receive a later terminal handling receipt. */
            allowSucceeded: true,
          };
          let retired = await agentTriggerDeliveryMethods.retireAgentTriggerDelivery(retirement);
          if (!retired) {
            /** A delivery can exhaust immediately before owner deletion wins.
             * Convert that operator-requeueable dead row into the same terminal
             * retirement receipt before removing its source record. */
            retired = await agentTriggerDeliveryMethods.retireAgentTriggerDelivery({
              ...retirement,
              onlyIfDead: true,
            });
          }
          if (!retired) {
            /** Successful and dead delivery receipts have bounded retention.
             * A source in `published` proves the delivery existed, so a missing
             * receipt after both retirement attempts is terminal absence. */
            const fenced =
              await agentQueuedTurnMethods.beginAgentQueuedTurnMissingDeliveryRetirement({
                deliveryKey,
              });
            if (fenced) {
              const delivery =
                await agentTriggerDeliveryMethods.getAgentTriggerDelivery(deliveryKey);
              if (delivery == null) {
                retired = await agentQueuedTurnMethods.markAgentQueuedTurnMissingDeliveryRetired({
                  deliveryKey,
                });
              }
            }
          }
          if (retired) {
            await agentQueuedTurnMethods.markAgentQueuedTurnDeliveryRetired({ deliveryKey });
          }
        }),
      );
      await agentQueuedTurnMethods.deletePreparedAgentQueuedTurnConversations({
        user: owner,
        targets: conversations,
      });
    },
  });

  // ACL entry methods (used internally for removeAllPermissions)
  const aclEntryMethods = createAclEntryMethods(mongoose);

  const systemGrantMethods = createSystemGrantMethods(mongoose);

  // Internal removeAllPermissions: use deleteAclEntries from aclEntryMethods
  // instead of requiring it as an external dep from PermissionService
  const removeAllPermissions =
    deps.removeAllPermissions ??
    (async ({ resourceType, resourceId }: { resourceType: string; resourceId: unknown }) => {
      await aclEntryMethods.deleteAclEntries({ resourceType, resourceId });
    });

  // Role and user-group methods with optional cache injection; user-group methods
  // are created before prompt methods so prompt methods can resolve ACL principals.
  // The membership hook is late-bound: prompt methods do not exist yet here.
  const promptAccessInvalidator: { current?: () => Promise<void> } = {};
  function withRoleRecovery(invalidate?: (tenantId?: string) => Promise<void>): RoleMethods {
    return createRoleMethods(mongoose, {
      getCache: deps.getCache,
      async invalidateRecoveredRole(tenantId) {
        await settleWrites([invalidate?.(tenantId), promptAccessInvalidator.current?.()]);
      },
    });
  }
  const userGroupDeps: UserGroupDeps = {
    getCache: deps.getCache,
    onMemberGroupsInvalidated: () => promptAccessInvalidator.current?.(),
  };
  const roleMethods = withRoleRecovery();
  const userGroupMethods = createUserGroupMethods(mongoose, userGroupDeps);

  const promptDeps: PromptDeps = {
    removeAllPermissions,
    getSoleOwnedResourceIds: aclEntryMethods.getSoleOwnedResourceIds,
    getCache: deps.getCache,
    getUserPrincipals: userGroupMethods.getUserPrincipals,
    findAccessibleResources: aclEntryMethods.findAccessibleResources,
    findPublicResourceIds: aclEntryMethods.findPublicResourceIds,
  };
  const promptMethods = createPromptMethods(mongoose, promptDeps);
  promptAccessInvalidator.current = promptMethods.invalidatePromptGroupAccessContext;

  const skillDeps: SkillDeps = {
    removeAllPermissions,
    getSoleOwnedResourceIds: aclEntryMethods.getSoleOwnedResourceIds,
  };
  const skillMethods = createSkillMethods(mongoose, skillDeps);
  const skillSharingMethods = createSkillSharingMethods(mongoose, aclEntryMethods);

  // Tier 1: action methods (created as variable for agent dependency)
  const actionMethods = createActionMethods(mongoose);

  // Tier 5: agent methods need removeAllPermissions + getActions
  const agentDeps: AgentDeps = {
    removeAllPermissions,
    getActions: actionMethods.getActions,
    getSoleOwnedResourceIds: aclEntryMethods.getSoleOwnedResourceIds,
    getUserPrincipals: userGroupMethods.getUserPrincipals,
    findAccessibleResources: aclEntryMethods.findAccessibleResources,
    isExternalSkillId: deps.isExternalSkillId,
    getCache: deps.getCache,
  };
  const agentMethods = createAgentMethods(mongoose, agentDeps);
  return {
    ...createUserMethods(mongoose, {
      getCache: deps.getCache,
      getChannelStorageConfig: deps.getChannelStorageConfig,
    }),
    ...createToolApprovalGrantMethods(mongoose),
    ...createIntegrationAccountMethods(mongoose),
    ...createSessionMethods(mongoose),
    ...createTokenMethods(mongoose),
    ...createTokenListMethods(mongoose),
    ...createRefreshTokenBridgeMethods(mongoose),
    ...createOpenIDRefreshFlightMethods(mongoose),
    ...createResourceLockMethods(mongoose),
    ...createProcessPresenceMethods(mongoose),
    ...createHealthMethods(mongoose),
    ...createRunBudgetMethods(mongoose),
    ...createAgentKeyRunMethods(mongoose),
    ...createSubagentContentMethods(mongoose),
    ...createPasskeyMethods(mongoose),
    ...createUserTextKeyMethods(mongoose),
    withRoleRecovery,
    ...roleMethods,
    ...createKeyMethods(mongoose, deps),
    ...createFileMethods(mongoose),
    ...createFileStorageMethods(mongoose),
    ...createMemoryMethods(mongoose),
    ...(deps.toolFavorites ?? createToolFavoriteMethods(mongoose)),
    ...createAgentCategoryMethods(mongoose),
    ...createAgentApiKeyMethods(mongoose),
    ...createAgentChannelMethods(mongoose, deps.getChannelStorageConfig),
    ...createMCPServerMethods(mongoose, {
      getSoleOwnedResourceIds: aclEntryMethods.getSoleOwnedResourceIds,
    }),
    ...createCodeEnvironmentMethods(mongoose),
    ...createAccessRoleMethods(mongoose),
    ...userGroupMethods,
    ...createPermissionPrincipalMethods(mongoose, userGroupMethods.invalidatePrincipalMemberships),
    ...aclEntryMethods,
    ...systemGrantMethods,
    ...createAuditLogMethods(mongoose),
    ...createShareMethods(mongoose),
    ...createPluginAuthMethods(mongoose),
    ...createAgentSecretMethods(mongoose),
    /* Tier 1 */
    ...actionMethods,
    ...createLegacyMethods(mongoose),
    ...createHandoffMethods(mongoose),
    ...createBannerMethods(mongoose),
    ...createToolCallMethods(mongoose),
    ...createCategoriesMethods(mongoose),
    ...createPresetMethods(mongoose),
    /* Tier 2 */
    ...createConversationTagMethods(mongoose),
    ...createConversationImportMethods(mongoose),
    ...messageMethods,
    ...playground,
    ...conversationMethods,
    ...createConversationMetadataMethods(mongoose),
    ...createChatProjectMethods(mongoose, projectAccess, aclEntryMethods),
    ...createChatProjectOwnerMethods(mongoose),
    ...projectAccess,
    ...createProjectChatMethods(mongoose),
    /* Tier 3 */
    ...txMethods,
    ...transactionMethods,
    ...createRunStorageMethods(mongoose),
    ...spendTokensMethods,
    ...promptMethods,
    ...skillMethods,
    ...skillSharingMethods,
    ...createSkillSyncMethods(mongoose),
    ...createSkillLifecycleMethods(mongoose),
    ...createSkillRevisionMethods(mongoose),
    ...createExhibitMethods(mongoose, aclEntryMethods),
    ...createPluginMethods(mongoose, aclEntryMethods),
    ...createListingMethods(mongoose),
    ...createListingModerationMethods(mongoose),
    ...createListingBrowseMethods(mongoose, {
      findAccessibleResources: aclEntryMethods.findAccessibleResources,
    }),
    ...createListingInstallMethods(mongoose, {
      findAccessibleResources: aclEntryMethods.findAccessibleResources,
    }),
    ...agentTriggerDeliveryMethods,
    ...agentQueuedTurnMethods,
    ...createScheduleMethods(mongoose),
    /* Tier 5 */
    ...agentMethods,
    createSessionReader: createSessionReadMethods(mongoose, {
      getUserPrincipals: userGroupMethods.getUserPrincipals,
      findAccessibleResources: aclEntryMethods.findAccessibleResources,
    }),
    /* Config */
    ...createConfigMethods(mongoose),
    ...createPrincipalMethods(mongoose),
    /* MCP authority proofs */
    ...createMCPAuthorityMethods(mongoose),
    /* Insights */
    ...createInsightsMethods(mongoose),
    ...createUsageMethods(mongoose),
  };
}

export { ChatProjectError } from './chatProject';
export { parseProjectChatCursor } from './projectChats';
export { projectChatRoot } from './share';
export type {
  SharedForkSnapshot,
  SharedMessagesPreflight,
  GetSharedMessagesOptions,
  SharedLinkContentPreflight,
} from './share';
export type {
  ProjectChat,
  ProjectChatFile,
  ProjectChatCursor,
  ProjectChatStatus,
  ShareProjectChatInput,
  ShareProjectChatResult,
  ShareProjectChatErrorCode,
} from './projectChats';
export type { ChatProjectViewer, ChatProjectGrant } from './chatProjectAccess';
export { deriveListingVisibility } from './listing';
export { MAX_LISTING_JOB_ATTEMPTS, LISTING_JOB_RETRY_DELAYS_MS } from './listingModeration';
export type {
  AudienceRequest,
  PendingVersion,
  ReviewQueueItem,
  ReviewQueuePage,
  ModerationResult,
  ListingJobRecord,
  ListingJobView,
} from './listingModeration';
export type { ListingShareView } from './listing';
export type { InstallRecord, InstalledRef } from './installs';
export { COUNTED_INSTALL_STATES } from './installs';
export type {
  InstallableListing,
  InstallableResult,
  InstallStatusRecord,
  ListingInstallMethods,
} from './listingInstall';
export type {
  ListingRow,
  ListingBrowseMethods,
  ListingViewer,
  BrowseListingsParams,
  BrowseListingsResult,
  ListingDetailRecord,
  ListingDetailResult,
} from './listingBrowse';
export type { ChatProjectErrorCode } from './chatProject';
export {
  InvalidAvailableProjectFilesCursorError,
  parseAvailableProjectFilesCursor,
  MAX_AVAILABLE_PROJECT_FILES_LIMIT,
  DEFAULT_AVAILABLE_PROJECT_FILES_LIMIT,
} from './file';

export type {
  UserMethods,
  PasskeyMethods,
  UserTextKeyMethods,
  SessionMethods,
  TokenMethods,
  RefreshTokenBridgeMethods,
  OpenIDRefreshFlightMethods,
  ResourceLockMethods,
  RoleMethods,
  KeyMethods,
  MemoryMethods,
  FileMethods,
  FileStorageMethods,
  FileOwnerScope,
  AvailableProjectFileRecord,
  ClearFileCodeEnvRefsParams,
  ClearFileEmbeddingsParams,
  FileEmbeddingRecovery,
  AvailableProjectFilesOptions,
  AvailableProjectFilesResult,
  ProjectFileRecord,
  OwnedFileRecord,
  ProjectFilesOptions,
  ToolFavoriteMethods,
  AgentCategoryMethods,
  AgentApiKeyMethods,
  AgentChannelMethods,
  MCPServerMethods,
  CodeEnvironmentMethods,
  UserGroupMethods,
  AclEntryMethods,
  SystemGrantMethods,
  AuditLogMethods,
  ShareMethods,
  ChooseSharedArtifacts,
  SharedLinkAccessRecord,
  AccessRoleMethods,
  PluginAuthMethods,
  AgentSecretMethods,
  ActionMethods,
  LegacyMethods,
  HandoffMethods,
  BannerMethods,
  ToolCallMethods,
  CategoriesMethods,
  PresetMethods,
  ConversationTagMethods,
  ConversationImportMethods,
  MessageMethods,
  ParentSubagentTaskRecord,
  ParentSubagentThreadRecord,
  SubagentThreadViewMessageRecord,
  SubagentTaskResultClaim,
  BackgroundToolResultClaim,
  BackgroundToolResultRecord,
  ConversationTraceRefs,
  SampledTraceMessage,
  ConversationMethods,
  AgentEventActorReconciliationStorageMetrics,
  ChatProjectMethods,
  ChatProjectOwnerMethods,
  ChatProjectAccessMethods,
  ProjectChatMethods,
  TxMethods,
  TransactionMethods,
  RunStorageMethods,
  SpendTokensMethods,
  PromptMethods,
  SkillMethods,
  SkillDeps,
  CreateSkillInput,
  CreateSkillResult,
  UpdateSkillInput,
  UpsertSkillFileInput,
  ListSkillsByAccessParams,
  ListSkillsByAccessResult,
  UpdateSkillResult,
  ValidationIssue,
  DeleteSkillCleanupStep,
  DeleteSkillResult,
  SkillSyncStatusInput,
  SkillSyncCredentialSummary,
  UpsertSkillSyncCredentialInput,
  SkillSyncMethods,
  SkillLifecycleMethods,
  SkillRevisionMethods,
  SkillSuggestionOutcome,
  PluginMethods,
  PluginToPrune,
  ExhibitMethods,
  AgentTriggerDeliveryMethods,
  AgentQueuedTurnMethods,
  AgentTriggerProducerLeaseStatus,
  AgentEventActorReceiptMetric,
  AgentEventItemDelivery,
  AgentEventActorReceiptStorageMetrics,
  ScheduleMethods,
  UpdateScheduleOptions,
  AgentMethods,
  AgentGraphNode,
  AgentPluginSource,
  AgentGraphAccess,
  AgentGraphAccessContext,
  ConfigMethods,
  PrincipalMethods,
  MCPAuthorityMethods,
  MCPAuthorityMethodHooks,
  MCPAuthorityConfigSourceDocument,
  MCPAuthorityCredentialSourceDocument,
  UsageMethods,
  InsightsMethods,
};

export { recordAgentEventActorReceiptMetric, setAgentEventActorReceiptMetricObserver };

export {
  InvalidFileCursorError,
  encodeFileCursor,
  decodeFileCursor,
  buildCursorPredicate,
  FILE_LIST_SORT_FIELDS,
  TRASH_SORT_FIELDS,
  SORT_ORDERS,
} from './fileCursor';
export type { CursorSortField, DecodedFileCursor } from './fileCursor';
export type { ListFilesPageOptions } from './file';
export type { ListTrashedFilesOptions } from './fileTrash';
export { createToolFavoriteMethods } from './favorite';
export { defaultAgentCategories } from './agentCategory';
export type { AgentCategoryCount, DefaultAgentCategory } from './agentCategory';
