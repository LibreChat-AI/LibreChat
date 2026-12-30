import {
  createArtifactBlobModel,
  createArtifactConsentModel,
  createArtifactMarkupModel,
  createArtifactNoteModel,
  createArtifactLinkModel,
  createArtifactModel,
  createArtifactReportModel,
  createArtifactVersionModel,
} from './exhibit';
import {
  createInstallModel,
  createListingModel,
  createListingJobModel,
  createListingBlobModel,
  createListingReportModel,
  createListingVersionModel,
} from './listing';
import {
  createChannelReplyModel,
  createChannelFeedbackEventModel,
  createChannelFeedbackModel,
} from './channelFeedback';
import { createPluginInstallModel, createPluginVersionModel, createPluginModel } from './plugin';
import { createAgentQueuedTurnModel, createAgentQueuedTurnSequenceModel } from './queuedTurn';
import { createAgentSecretModel, createOwnAgentSecretModel } from './agentSecret';
import { createChannelRunModel, createChannelLaneModel } from './channelRun';
import { createAgentTriggerLaneSequenceModel } from './triggerLaneSequence';
import { createScheduleModel, createScheduleRunModel } from './schedule';
import { getTenantIndexMigrationHint } from '~/migrations/tenantIndexes';
import { createSkillSyncCredentialModel } from './skillSyncCredential';
import { createOpenIDRefreshFlightModel } from './openidRefreshFlight';
import { createAgentTriggerUserPurgeModel } from './triggerUserPurge';
import { createRefreshTokenBridgeModel } from './refreshTokenBridge';
import { createUsageModel, createUsageCoverageModel } from './usage';
import { createIntegrationAccountModel } from './integrationAccount';
import { createAgentTriggerDeliveryModel } from './triggerDelivery';
import { createAgentEventSubscriptionModel } from './subscription';
import { createToolApprovalGrantModel } from './toolApprovalGrant';
import { createSkillUploadIntentModel } from './skillUploadIntent';
import { createAgentEventConnectionModel } from './connection';
import { createSubagentContentModel } from './subagentContent';
import { createChannelIdentityModel } from './channelIdentity';
import { createSkillSyncStatusModel } from './skillSyncStatus';
import { createConversationTagModel } from './conversationTag';
import { createCodeEnvironmentModel } from './codeEnvironment';
import { createProcessPresenceModel } from './processPresence';
import { createSkillRevisionModel } from './skillRevision';
import { createSkillDeletionModel } from './skillDeletion';
import { createAgentCategoryModel } from './agentCategory';
import { createResponseScopeModel } from './responseScope';
import { createChannelScopeModel } from './channelScope';
import { createResourceLockModel } from './resourceLock';
import { createStoredResponseModel } from './response';
import { createChatProjectModel } from './chatProject';
import { createAgentApiKeyModel } from './agentApiKey';
import { createTransactionModel } from './transaction';
import { createAgentKeyRunModel } from './agentKeyRun';
import { createPromptGroupModel } from './promptGroup';
import { createSystemGrantModel } from './systemGrant';
import { createMCPAudienceModel } from './mcpAudience';
import { createAgentEventLogModel } from './eventLog';
import { createAgentEventWatchModel } from './watch';
import { createPluginAuthModel } from './pluginAuth';
import { createSharedLinkModel } from './sharedLink';
import { createAccessRoleModel } from './accessRole';
import { createToolFavoriteModel } from './favorite';
import { createAgentChannelModel } from './channel';
import { createRunBudgetModel } from './runBudget';
import { createMCPServerModel } from './mcpServer';
import { createSkillFileModel } from './skillFile';
import { createUserTextKeyModel } from './textKey';
import { createConversationModel } from './convo';
import { createToolCallModel } from './toolCall';
import { createAclEntryModel } from './aclEntry';
import { createAuditLogModel } from './auditLog';
import { createMCPNameModel } from './mcpName';
import { createSessionModel } from './session';
import { createPasskeyModel } from './passkey';
import { createBalanceModel } from './balance';
import { createMessageModel } from './message';
import { retryUpserts } from '~/utils/upsert';
import { createActionModel } from './action';
import { createBannerModel } from './banner';
import { createPresetModel } from './preset';
import { createPromptModel } from './prompt';
import { createMemoryModel } from './memory';
import { createConfigModel } from './config';
import { createTokenModel } from './token';
import { createAgentModel } from './agent';
import { createSkillModel } from './skill';
import { createGroupModel } from './group';
import { createUserModel } from './user';
import { createRoleModel } from './role';
import { createFileModel } from './file';
import { createKeyModel } from './key';
import logger from '~/config/winston';

/**
 * Creates all database models for all collections
 */
export function createModels(mongoose: typeof import('mongoose')): {
  User: ReturnType<typeof createUserModel>;
  StoredResponse: ReturnType<typeof createStoredResponseModel>;
  ResponseScope: ReturnType<typeof createResponseScopeModel>;
  ToolApprovalGrant: ReturnType<typeof createToolApprovalGrantModel>;
  Token: ReturnType<typeof createTokenModel>;
  Session: ReturnType<typeof createSessionModel>;
  Passkey: ReturnType<typeof createPasskeyModel>;
  UserTextKey: ReturnType<typeof createUserTextKeyModel>;
  Balance: ReturnType<typeof createBalanceModel>;
  Conversation: ReturnType<typeof createConversationModel>;
  ChatProject: ReturnType<typeof createChatProjectModel>;
  CodeEnvironment: ReturnType<typeof createCodeEnvironmentModel>;
  Message: ReturnType<typeof createMessageModel>;
  SubagentContent: ReturnType<typeof createSubagentContentModel>;
  Agent: ReturnType<typeof createAgentModel>;
  AgentApiKey: ReturnType<typeof createAgentApiKeyModel>;
  AgentChannel: ReturnType<typeof createAgentChannelModel>;
  ChannelIdentity: ReturnType<typeof createChannelIdentityModel>;
  ChannelScope: ReturnType<typeof createChannelScopeModel>;
  ChannelRun: ReturnType<typeof createChannelRunModel>;
  ChannelLane: ReturnType<typeof createChannelLaneModel>;
  ChannelReply: ReturnType<typeof createChannelReplyModel>;
  ChannelFeedbackEvent: ReturnType<typeof createChannelFeedbackEventModel>;
  ChannelFeedback: ReturnType<typeof createChannelFeedbackModel>;
  AgentCategory: ReturnType<typeof createAgentCategoryModel>;
  MCPName: ReturnType<typeof createMCPNameModel>;
  MCPAudiencePage: ReturnType<typeof createMCPAudienceModel>;
  MCPServer: ReturnType<typeof createMCPServerModel>;
  Role: ReturnType<typeof createRoleModel>;
  Action: ReturnType<typeof createActionModel>;
  File: ReturnType<typeof createFileModel>;
  Banner: ReturnType<typeof createBannerModel>;
  Key: ReturnType<typeof createKeyModel>;
  PluginAuth: ReturnType<typeof createPluginAuthModel>;
  AgentSecret: ReturnType<typeof createAgentSecretModel>;
  OwnAgentSecret: ReturnType<typeof createOwnAgentSecretModel>;
  Transaction: ReturnType<typeof createTransactionModel>;
  AgentKeyRun: ReturnType<typeof createAgentKeyRunModel>;
  Preset: ReturnType<typeof createPresetModel>;
  Prompt: ReturnType<typeof createPromptModel>;
  PromptGroup: ReturnType<typeof createPromptGroupModel>;
  Skill: ReturnType<typeof createSkillModel>;
  SkillFile: ReturnType<typeof createSkillFileModel>;
  SkillDeletion: ReturnType<typeof createSkillDeletionModel>;
  SkillRevision: ReturnType<typeof createSkillRevisionModel>;
  SkillUploadIntent: ReturnType<typeof createSkillUploadIntentModel>;
  SkillSyncCredential: ReturnType<typeof createSkillSyncCredentialModel>;
  SkillSyncStatus: ReturnType<typeof createSkillSyncStatusModel>;
  Plugin: ReturnType<typeof createPluginModel>;
  PluginVersion: ReturnType<typeof createPluginVersionModel>;
  PluginInstall: ReturnType<typeof createPluginInstallModel>;
  Artifact: ReturnType<typeof createArtifactModel>;
  ArtifactVersion: ReturnType<typeof createArtifactVersionModel>;
  ArtifactBlob: ReturnType<typeof createArtifactBlobModel>;
  ArtifactReport: ReturnType<typeof createArtifactReportModel>;
  ArtifactLink: ReturnType<typeof createArtifactLinkModel>;
  ArtifactConsent: ReturnType<typeof createArtifactConsentModel>;
  ArtifactMarkup: ReturnType<typeof createArtifactMarkupModel>;
  ArtifactNote: ReturnType<typeof createArtifactNoteModel>;
  Listing: ReturnType<typeof createListingModel>;
  ListingVersion: ReturnType<typeof createListingVersionModel>;
  ListingBlob: ReturnType<typeof createListingBlobModel>;
  ListingReport: ReturnType<typeof createListingReportModel>;
  ListingJob: ReturnType<typeof createListingJobModel>;
  Install: ReturnType<typeof createInstallModel>;
  ConversationTag: ReturnType<typeof createConversationTagModel>;
  SharedLink: ReturnType<typeof createSharedLinkModel>;
  ToolCall: ReturnType<typeof createToolCallModel>;
  MemoryEntry: ReturnType<typeof createMemoryModel>;
  ToolFavorite: ReturnType<typeof createToolFavoriteModel>;
  AccessRole: ReturnType<typeof createAccessRoleModel>;
  AclEntry: ReturnType<typeof createAclEntryModel>;
  SystemGrant: ReturnType<typeof createSystemGrantModel>;
  AuditLog: ReturnType<typeof createAuditLogModel>;
  Group: ReturnType<typeof createGroupModel>;
  Config: ReturnType<typeof createConfigModel>;
  AgentTriggerDelivery: ReturnType<typeof createAgentTriggerDeliveryModel>;
  AgentTriggerLaneSequence: ReturnType<typeof createAgentTriggerLaneSequenceModel>;
  AgentTriggerUserPurge: ReturnType<typeof createAgentTriggerUserPurgeModel>;
  AgentQueuedTurn: ReturnType<typeof createAgentQueuedTurnModel>;
  AgentQueuedTurnSequence: ReturnType<typeof createAgentQueuedTurnSequenceModel>;
  AgentEventConnection: ReturnType<typeof createAgentEventConnectionModel>;
  IntegrationAccount: ReturnType<typeof createIntegrationAccountModel>;
  AgentEventSubscription: ReturnType<typeof createAgentEventSubscriptionModel>;
  AgentEventWatch: ReturnType<typeof createAgentEventWatchModel>;
  AgentEventLog: ReturnType<typeof createAgentEventLogModel>;
  Schedule: ReturnType<typeof createScheduleModel>;
  ScheduleRun: ReturnType<typeof createScheduleRunModel>;
  RefreshTokenBridge: ReturnType<typeof createRefreshTokenBridgeModel>;
  OpenIDRefreshFlight: ReturnType<typeof createOpenIDRefreshFlightModel>;
  UsageCoverage: ReturnType<typeof createUsageCoverageModel>;
  ItemUsage: ReturnType<typeof createUsageModel>;
  RunBudget: ReturnType<typeof createRunBudgetModel>;
  ResourceLock: ReturnType<typeof createResourceLockModel>;
  ProcessPresence: ReturnType<typeof createProcessPresenceModel>;
} {
  retryUpserts(mongoose);
  const models = {
    User: createUserModel(mongoose),
    StoredResponse: createStoredResponseModel(mongoose),
    ResponseScope: createResponseScopeModel(mongoose),
    ToolApprovalGrant: createToolApprovalGrantModel(mongoose),
    Token: createTokenModel(mongoose),
    Session: createSessionModel(mongoose),
    Passkey: createPasskeyModel(mongoose),
    UserTextKey: createUserTextKeyModel(mongoose),
    Balance: createBalanceModel(mongoose),
    Conversation: createConversationModel(mongoose),
    ChatProject: createChatProjectModel(mongoose),
    CodeEnvironment: createCodeEnvironmentModel(mongoose),
    Message: createMessageModel(mongoose),
    SubagentContent: createSubagentContentModel(mongoose),
    Agent: createAgentModel(mongoose),
    AgentApiKey: createAgentApiKeyModel(mongoose),
    AgentChannel: createAgentChannelModel(mongoose),
    ChannelIdentity: createChannelIdentityModel(mongoose),
    ChannelScope: createChannelScopeModel(mongoose),
    ChannelRun: createChannelRunModel(mongoose),
    ChannelLane: createChannelLaneModel(mongoose),
    ChannelReply: createChannelReplyModel(mongoose),
    ChannelFeedbackEvent: createChannelFeedbackEventModel(mongoose),
    ChannelFeedback: createChannelFeedbackModel(mongoose),
    AgentCategory: createAgentCategoryModel(mongoose),
    MCPName: createMCPNameModel(mongoose),
    MCPAudiencePage: createMCPAudienceModel(mongoose),
    MCPServer: createMCPServerModel(mongoose),
    Role: createRoleModel(mongoose),
    Action: createActionModel(mongoose),
    File: createFileModel(mongoose),
    Banner: createBannerModel(mongoose),
    Key: createKeyModel(mongoose),
    PluginAuth: createPluginAuthModel(mongoose),
    AgentSecret: createAgentSecretModel(mongoose),
    OwnAgentSecret: createOwnAgentSecretModel(mongoose),
    Transaction: createTransactionModel(mongoose),
    AgentKeyRun: createAgentKeyRunModel(mongoose),
    Preset: createPresetModel(mongoose),
    Prompt: createPromptModel(mongoose),
    PromptGroup: createPromptGroupModel(mongoose),
    Skill: createSkillModel(mongoose),
    SkillFile: createSkillFileModel(mongoose),
    SkillDeletion: createSkillDeletionModel(mongoose),
    SkillRevision: createSkillRevisionModel(mongoose),
    SkillUploadIntent: createSkillUploadIntentModel(mongoose),
    SkillSyncCredential: createSkillSyncCredentialModel(mongoose),
    SkillSyncStatus: createSkillSyncStatusModel(mongoose),
    Plugin: createPluginModel(mongoose),
    PluginVersion: createPluginVersionModel(mongoose),
    PluginInstall: createPluginInstallModel(mongoose),
    Artifact: createArtifactModel(mongoose),
    ArtifactVersion: createArtifactVersionModel(mongoose),
    ArtifactBlob: createArtifactBlobModel(mongoose),
    ArtifactReport: createArtifactReportModel(mongoose),
    ArtifactLink: createArtifactLinkModel(mongoose),
    ArtifactConsent: createArtifactConsentModel(mongoose),
    ArtifactMarkup: createArtifactMarkupModel(mongoose),
    ArtifactNote: createArtifactNoteModel(mongoose),
    Listing: createListingModel(mongoose),
    ListingVersion: createListingVersionModel(mongoose),
    ListingBlob: createListingBlobModel(mongoose),
    ListingReport: createListingReportModel(mongoose),
    ListingJob: createListingJobModel(mongoose),
    Install: createInstallModel(mongoose),
    ConversationTag: createConversationTagModel(mongoose),
    SharedLink: createSharedLinkModel(mongoose),
    ToolCall: createToolCallModel(mongoose),
    MemoryEntry: createMemoryModel(mongoose),
    ToolFavorite: createToolFavoriteModel(mongoose),
    AccessRole: createAccessRoleModel(mongoose),
    AclEntry: createAclEntryModel(mongoose),
    SystemGrant: createSystemGrantModel(mongoose),
    AuditLog: createAuditLogModel(mongoose),
    Group: createGroupModel(mongoose),
    Config: createConfigModel(mongoose),
    AgentTriggerDelivery: createAgentTriggerDeliveryModel(mongoose),
    AgentTriggerLaneSequence: createAgentTriggerLaneSequenceModel(mongoose),
    AgentTriggerUserPurge: createAgentTriggerUserPurgeModel(mongoose),
    AgentQueuedTurn: createAgentQueuedTurnModel(mongoose),
    AgentQueuedTurnSequence: createAgentQueuedTurnSequenceModel(mongoose),
    AgentEventConnection: createAgentEventConnectionModel(mongoose),
    IntegrationAccount: createIntegrationAccountModel(mongoose),
    AgentEventSubscription: createAgentEventSubscriptionModel(mongoose),
    AgentEventWatch: createAgentEventWatchModel(mongoose),
    AgentEventLog: createAgentEventLogModel(mongoose),
    Schedule: createScheduleModel(mongoose),
    ScheduleRun: createScheduleRunModel(mongoose),
    RefreshTokenBridge: createRefreshTokenBridgeModel(mongoose),
    OpenIDRefreshFlight: createOpenIDRefreshFlightModel(mongoose),
    ItemUsage: createUsageModel(mongoose),
    UsageCoverage: createUsageCoverageModel(mongoose),
    RunBudget: createRunBudgetModel(mongoose),
    ResourceLock: createResourceLockModel(mongoose),
    ProcessPresence: createProcessPresenceModel(mongoose),
  };
  /**
   * Background index builds fail silently unless an 'index' listener is
   * attached (e.g. Amazon DocumentDB <5.0 rejecting partialFilterExpression),
   * leaving unique constraints unenforced with no trace in the logs.
   */
  for (const model of Object.values(models)) {
    if (model.listenerCount('index') === 0) {
      model.on('index', (error?: Error) => {
        if (error) {
          logger.error(`Index build failed for "${model.modelName}": ${error.message}`);
          // eslint-disable-next-line no-restricted-syntax -- Collection name metadata only, no raw driver operations.
          const hint = getTenantIndexMigrationHint(model.collection.collectionName, error);
          if (hint) {
            logger.warn(hint);
          }
        }
      });
    }
  }
  return models;
}
