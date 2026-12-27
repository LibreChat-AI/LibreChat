/** The key an agent's editors saved for one of its tools. One row holds the whole key. */
export interface IAgentSecret {
  agentId: string;
  /** The tool the key is for; see `AgentToolKeys` in `librechat-data-provider`. */
  slot: string;
  /** Names of the saved fields, never their values. */
  fields: string[];
  /** All values of the key, encrypted together. Absent once the key is lost. */
  value?: string;
  setBy?: string;
  /** Why the key is gone while the agent still expects one. */
  lost?: 'account_deleted';
  tenantId?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

export type AgentSecretRecord = Omit<IAgentSecret, 'value'>;

export interface AgentSecretKey {
  agentId: string;
  slot: string;
}

export interface SaveAgentSecretInput extends AgentSecretKey {
  fields: string[];
  /** Already encrypted. */
  value: string;
  setBy: string;
}
