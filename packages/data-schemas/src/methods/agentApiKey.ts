import type { Types } from 'mongoose';
import type {
  AgentApiKeyCreateResult,
  AgentApiKeyCreateData,
  AgentApiKeyListItem,
  IAgentApiKey,
  AgentApiKeyBinding,
} from '~/types';
import { isChannelOwnerClosed, openChannelOwner } from './channelOwner';
import { getTenantId, SYSTEM_TENANT_ID } from '~/config/tenantContext';
import { createChannelIndexGate } from './channelIndexes';
import { hashToken, getRandomValues } from '~/crypto';
import { endWaitingRuns } from './waitingRuns';
import logger from '~/config/winston';

const API_KEY_PREFIX = 'sk-';
const API_KEY_LENGTH = 32;

async function keyDigest(key: string, bound: boolean): Promise<string> {
  const digest = await hashToken(bound ? `bound:${key}` : key);
  // Legacy validators produce only hex digests, even for attacker-chosen wrappers.
  return bound ? `bound-v1:${digest}` : digest;
}

export function createAgentApiKeyMethods(mongoose: typeof import('mongoose')): {
  createAgentApiKey: (data: AgentApiKeyCreateData) => Promise<AgentApiKeyCreateResult>;
  validateAgentApiKey: (apiKey: string) => Promise<{
    userId: Types.ObjectId;
    keyId: Types.ObjectId;
    mcpStrict?: boolean;
    ownChatsOnly?: boolean;
  } | null>;
  /** Private grant lookup; its caller must authorize the binding before authentication. */
  validateBoundAgentApiKey: (apiKey: string) => Promise<{
    userId: string;
    keyId: string;
    binding: AgentApiKeyBinding;
  } | null>;
  listAgentApiKeys: (userId: string | Types.ObjectId) => Promise<AgentApiKeyListItem[]>;
  deleteAgentApiKey: (
    keyId: string | Types.ObjectId,
    userId: string | Types.ObjectId,
  ) => Promise<boolean>;
  deleteAllAgentApiKeys: (userId: string | Types.ObjectId) => Promise<number>;
  getAgentApiKeyById: (
    keyId: string | Types.ObjectId,
    userId: string | Types.ObjectId,
  ) => Promise<AgentApiKeyListItem | null>;
} {
  const ensureBoundKeyIndexes = createChannelIndexGate(() => [mongoose.models.AgentApiKey]);
  async function generateApiKey(
    bound: boolean,
  ): Promise<{ key: string; keyHash: string; keyPrefix: string }> {
    const randomPart = await getRandomValues(API_KEY_LENGTH);
    const key = `${bound ? 'sk-bound-' : API_KEY_PREFIX}${randomPart}`;
    const keyHash = await keyDigest(key, bound);
    const keyPrefix = key.slice(0, bound ? 16 : 8);
    return { key, keyHash, keyPrefix };
  }

  async function createAgentApiKey(data: AgentApiKeyCreateData): Promise<AgentApiKeyCreateResult> {
    try {
      const AgentApiKey = mongoose.models.AgentApiKey;
      const { key, keyHash, keyPrefix } = await generateApiKey(data.binding != null);

      let tenantId = getTenantId();
      if (data.binding && tenantId === SYSTEM_TENANT_ID) {
        const owner = await mongoose.models.User.findById(data.userId)
          .select('tenantId')
          .lean<{ tenantId?: string } | null>();
        if (!owner) throw new Error('Bound-key owner unavailable');
        tenantId = owner.tenantId || undefined;
      }
      const record = {
        userId: data.userId,
        name: data.name,
        keyHash,
        keyPrefix,
        expiresAt: data.expiresAt || undefined,
        ...(data.mcpStrict != null && { mcpStrict: data.mcpStrict }),
        ...(data.ownChatsOnly && { ownChatsOnly: true }),
        ...(data.binding ? { binding: data.binding } : {}),
        ...(data.binding && tenantId ? { tenantId } : {}),
      };
      let apiKeyDoc: IAgentApiKey;
      if (data.binding) {
        await ensureBoundKeyIndexes();
        const owner = { userId: String(data.userId), tenantId };
        if (!(await openChannelOwner(mongoose, owner)))
          throw new Error('Bound-key owner unavailable');
        apiKeyDoc = await AgentApiKey.create({ ...record, unchecked: true });
        // Deletion closes the account before it looks for keys. Nobody has seen this one yet.
        if (await isChannelOwnerClosed(mongoose, owner)) {
          await AgentApiKey.deleteOne({ _id: apiKeyDoc._id });
          throw new Error('Bound-key owner unavailable');
        }
        await AgentApiKey.updateOne({ _id: apiKeyDoc._id }, { $unset: { unchecked: 1 } });
      } else apiKeyDoc = await AgentApiKey.create(record);

      return {
        id: String(apiKeyDoc._id),
        name: apiKeyDoc.name,
        keyPrefix,
        key,
        createdAt: apiKeyDoc.createdAt,
        expiresAt: apiKeyDoc.expiresAt,
        ...(apiKeyDoc.mcpStrict != null && { mcpStrict: apiKeyDoc.mcpStrict }),
        ...(apiKeyDoc.ownChatsOnly && { ownChatsOnly: true }),
      };
    } catch (error) {
      logger.error('[createAgentApiKey] Error creating API key:', error);
      throw error;
    }
  }

  async function lookupKey(apiKey: string): Promise<{
    userId: Types.ObjectId;
    keyId: Types.ObjectId;
    binding?: AgentApiKeyBinding;
    mcpStrict?: boolean;
    ownChatsOnly?: boolean;
  } | null> {
    const AgentApiKey = mongoose.models.AgentApiKey;
    const keyHash = await keyDigest(apiKey, apiKey.startsWith('sk-bound-'));

    const keyDoc = (await AgentApiKey.findOne({ keyHash }).lean()) as IAgentApiKey | null;

    if (!keyDoc) {
      return null;
    }
    if (apiKey.startsWith('sk-bound-') !== (keyDoc.binding != null)) return null;

    if (keyDoc.expiresAt && new Date(keyDoc.expiresAt) < new Date()) {
      return null;
    }

    AgentApiKey.updateOne({ _id: keyDoc._id }, { $set: { lastUsedAt: new Date() } }).catch(
      (error: unknown) => {
        logger.error('[validateAgentApiKey] Error updating lastUsedAt:', error);
      },
    );

    return {
      userId: keyDoc.userId,
      keyId: keyDoc._id as Types.ObjectId,
      ...(keyDoc.binding ? { binding: keyDoc.binding } : {}),
      ...(keyDoc.mcpStrict != null && { mcpStrict: keyDoc.mcpStrict }),
      ...(keyDoc.ownChatsOnly && { ownChatsOnly: true }),
    };
  }

  /** Ordinary production authentication never accepts a source-bound credential. */
  async function validateAgentApiKey(apiKey: string): Promise<{
    userId: Types.ObjectId;
    keyId: Types.ObjectId;
    mcpStrict?: boolean;
    ownChatsOnly?: boolean;
  } | null> {
    if (apiKey.startsWith('sk-bound-')) return null;
    const key = await lookupKey(apiKey);
    return key
      ? {
          userId: key.userId,
          keyId: key.keyId,
          ...(key.mcpStrict != null && { mcpStrict: key.mcpStrict }),
          ...(key.ownChatsOnly && { ownChatsOnly: true }),
        }
      : null;
  }

  async function validateBoundAgentApiKey(apiKey: string): Promise<{
    userId: string;
    keyId: string;
    binding: AgentApiKeyBinding;
  } | null> {
    if (!apiKey.startsWith('sk-bound-')) return null;
    const key = await lookupKey(apiKey);
    return key?.binding
      ? { userId: String(key.userId), keyId: String(key.keyId), binding: key.binding }
      : null;
  }

  async function listAgentApiKeys(userId: string | Types.ObjectId): Promise<AgentApiKeyListItem[]> {
    try {
      const AgentApiKey = mongoose.models.AgentApiKey;
      const keys = (await AgentApiKey.find({ userId })
        .sort({ createdAt: -1 })
        .lean()) as unknown as IAgentApiKey[];

      return keys.map((key) => ({
        id: (key._id as Types.ObjectId).toString(),
        name: key.name,
        keyPrefix: key.keyPrefix,
        lastUsedAt: key.lastUsedAt,
        expiresAt: key.expiresAt,
        createdAt: key.createdAt,
        ...(key.binding != null && { bound: true }),
        ...(key.mcpStrict != null && { mcpStrict: key.mcpStrict }),
        ...(key.ownChatsOnly && { ownChatsOnly: true }),
      }));
    } catch (error) {
      logger.error('[listAgentApiKeys] Error listing API keys:', error);
      throw error;
    }
  }

  async function deleteAgentApiKey(
    keyId: string | Types.ObjectId,
    userId: string | Types.ObjectId,
  ): Promise<boolean> {
    try {
      const AgentApiKey = mongoose.models.AgentApiKey;
      const result = await AgentApiKey.deleteOne({ _id: keyId, userId });
      if (result.deletedCount === 0) return false;
      const scope = { user: String(userId), source: String(keyId) };
      await endWaitingRuns(mongoose, scope, 'API_KEY_GONE');
      return true;
    } catch (error) {
      logger.error('[deleteAgentApiKey] Error deleting API key:', error);
      throw error;
    }
  }

  async function deleteAllAgentApiKeys(userId: string | Types.ObjectId): Promise<number> {
    try {
      const AgentApiKey = mongoose.models.AgentApiKey;
      const result = await AgentApiKey.deleteMany({ userId });
      return result.deletedCount;
    } catch (error) {
      logger.error('[deleteAllAgentApiKeys] Error deleting all API keys:', error);
      throw error;
    }
  }

  async function getAgentApiKeyById(
    keyId: string | Types.ObjectId,
    userId: string | Types.ObjectId,
  ): Promise<AgentApiKeyListItem | null> {
    try {
      const AgentApiKey = mongoose.models.AgentApiKey;
      const keyDoc = (await AgentApiKey.findOne({
        _id: keyId,
        userId,
      }).lean()) as IAgentApiKey | null;

      if (!keyDoc) {
        return null;
      }

      return {
        id: (keyDoc._id as Types.ObjectId).toString(),
        name: keyDoc.name,
        keyPrefix: keyDoc.keyPrefix,
        lastUsedAt: keyDoc.lastUsedAt,
        expiresAt: keyDoc.expiresAt,
        createdAt: keyDoc.createdAt,
        ...(keyDoc.binding ? { binding: keyDoc.binding } : {}),
        ...(keyDoc.mcpStrict != null && { mcpStrict: keyDoc.mcpStrict }),
        ...(keyDoc.ownChatsOnly && { ownChatsOnly: true }),
      };
    } catch (error) {
      logger.error('[getAgentApiKeyById] Error getting API key:', error);
      throw error;
    }
  }

  return {
    createAgentApiKey,
    validateAgentApiKey,
    validateBoundAgentApiKey,
    listAgentApiKeys,
    deleteAgentApiKey,
    deleteAllAgentApiKeys,
    getAgentApiKeyById,
  };
}

export type AgentApiKeyMethods = ReturnType<typeof createAgentApiKeyMethods>;
