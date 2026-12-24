import { Document, Types } from 'mongoose';

/** Server-only integration grant; a bound key is never an unrestricted personal key. */
export interface AgentApiKeyBinding {
  kind: string;
  id: string;
}

export interface IAgentApiKey extends Document {
  binding?: AgentApiKeyBinding;
  userId: Types.ObjectId;
  name: string;
  keyHash: string;
  keyPrefix: string;
  lastUsedAt?: Date;
  expiresAt?: Date;
  createdAt: Date;
  updatedAt: Date;
  tenantId?: string;
  /** MCP grants the owner made for this key, by the agent each one covers. */
  mcpGrants?: Record<string, unknown>;
  /** Refuse this key's runs when an MCP server does not load; unset follows the deployment. */
  mcpStrict?: boolean;
  /** The key reaches only chats in which it received an answer, up to that answer. */
  ownChatsOnly?: boolean;
}

export interface AgentApiKeyCreateData {
  binding?: AgentApiKeyBinding;
  userId: Types.ObjectId | string;
  name: string;
  expiresAt?: Date | null;
  /** Refuse this key's runs when an MCP server does not load; unset follows the deployment. */
  mcpStrict?: boolean;
  /** The key reaches only chats in which it received an answer, up to that answer. */
  ownChatsOnly?: boolean;
}

export interface AgentApiKeyCreateResult {
  id: string;
  name: string;
  keyPrefix: string;
  key: string;
  createdAt: Date;
  expiresAt?: Date;
  mcpStrict?: boolean;
  /** The key reaches only chats in which it received an answer, up to that answer. */
  ownChatsOnly?: boolean;
}

export interface AgentApiKeyListItem {
  binding?: AgentApiKeyBinding;
  /** In a list: the key was issued to an integration. The binding itself is not listed. */
  bound?: boolean;
  id: string;
  name: string;
  keyPrefix: string;
  lastUsedAt?: Date;
  expiresAt?: Date;
  createdAt: Date;
  /** The key's own choice whether its runs need every MCP server; absent when unset. */
  mcpStrict?: boolean;
  /** The key reaches only chats in which it received an answer, up to that answer. */
  ownChatsOnly?: boolean;
}
