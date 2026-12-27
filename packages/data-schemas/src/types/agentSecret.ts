/** A secret that an agent's editors saved, one row for each name. */
export interface IAgentSecret {
  agentId: string;
  /** The variable that a command finds it in. */
  name: string;
  /** Encrypted. Absent once the value is lost, and in a copy of an agent. */
  value?: string;
  /** Exact host names, the only ones that receive the value from a command. */
  hosts: string[];
  uses: { coding: boolean };
  /** Shown to people who enter a value of their own. */
  note?: string;
  setBy?: string;
  setAt?: Date;
  /** Why the value is gone while the agent still expects one. */
  lost?: 'account_deleted';
  tenantId?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

export type AgentSecretRecord = Omit<IAgentSecret, 'value'>;

export interface AgentSecretKey {
  agentId: string;
  name: string;
}

export type AgentSecretSettings = Pick<IAgentSecret, 'hosts' | 'uses' | 'note'>;

export interface SaveAgentSecretInput extends AgentSecretKey, AgentSecretSettings {
  /** Already encrypted. */
  value: string;
  setBy: string;
}

export interface ChangeAgentSecretInput extends AgentSecretKey, AgentSecretSettings {
  /** Who makes the change. Only the one who saved the value may widen where it goes. */
  actor: string;
}

/** The value that a person saved for a secret of an agent, for their own computers. */
export interface IOwnAgentSecret {
  agentId: string;
  name: string;
  userId: string;
  /** Encrypted. */
  value: string;
  /** The secret's hosts when the person saved the value. It is never sent to another one. */
  hosts: string[];
  tenantId?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

export type OwnAgentSecretRecord = Omit<IOwnAgentSecret, 'value'>;

export interface OwnAgentSecretKey extends AgentSecretKey {
  userId: string;
}

/** What a command of one person may use of an agent's secrets, with the values still encrypted. */
export interface CodingSecrets {
  secrets: Pick<IAgentSecret, 'name' | 'hosts' | 'setBy' | 'lost' | 'value'>[];
  own: Pick<IOwnAgentSecret, 'name' | 'hosts' | 'value'>[];
}
