/** The MongoDB actions a run needs. Creating or dropping a collection or an index is never one. */
type Right = 'find' | 'insert' | 'update' | 'remove' | 'listIndexes';

const READ: readonly Right[] = ['find'];
const APPEND: readonly Right[] = ['find', 'insert', 'update'];
const WRITE: readonly Right[] = ['find', 'insert', 'update', 'remove'];

/**
 * What the process that executes runs may do in the database, by collection. MongoDB refuses it
 * everything that is not named here.
 */
export const RUN_RIGHTS: Readonly<Record<string, readonly Right[]>> = {
  /* Chats and what belongs to them. */
  messages: WRITE,
  conversations: WRITE,
  files: WRITE,
  chatpublicationrepairs: [...WRITE, 'listIndexes'],
  messageDeletionJournal: READ,
  chatprojects: READ,

  /* The state of runs. */
  agent_checkpoints: [...WRITE, 'listIndexes'],
  agent_checkpoint_writes: [...WRITE, 'listIndexes'],
  agent_checkpoint_stores: APPEND,
  generationWriteFences: [...APPEND, 'listIndexes'],
  resourcelocks: [...WRITE, 'listIndexes'],
  resourceLockClocks: APPEND,
  agentkeyruns: APPEND,
  usagecoverages: ['find', 'remove'],
  storedresponses: ['find', 'update'],
  responsescopes: READ,
  agenttriggerdeliveries: ['find', 'update'],
  agenttriggerlanesequences: ['find', 'update', 'remove'],
  agentqueuedturns: APPEND,
  agentqueuedturnsequences: APPEND,
  schedules: ['find', 'update'],
  scheduleruns: ['find', 'update'],
  session_handoffs: ['find', 'update'],

  /* What a run spends is written by the web process (`charge.ts`). */
  balances: READ,

  /* Who may do what, and what runs are made of. */
  /* Users without their secrets; `users` itself is refused. */
  run_users: READ,
  roles: READ,
  configs: READ,
  accessroles: READ,
  systemgrants: READ,
  aclentries: APPEND,
  agents: READ,
  actions: READ,
  agentapikeys: READ,
  mcpservers: READ,
  pluginauths: READ,
  tokens: READ,
  prompts: READ,
  promptgroups: ['find', 'update'],
  memoryentries: READ,
  skills: ['find', 'insert'],
  skillfiles: ['find', 'update'],
  artifacts: APPEND,
  artifactversions: ['find', 'insert'],
  artifactblobs: ['insert'],
  artifactreports: READ,
  auditlogs: ['find', 'insert', 'listIndexes'],

  /* TODO: read only. The names of long action domains are kept here, beside the bans. */
  logs: APPEND,

  /* Looked at as the process starts. */
  playgroundStaging: READ,
  librechatCredentialMetadata: READ,
  mcp_authorization_fence_retries: ['find', 'listIndexes'],
};

export interface RunPrivilege {
  resource: { db: string; collection: string };
  actions: Right[];
}

/** The same as MongoDB's `createRole` takes it. */
export const createRunPrivileges = (db: string): RunPrivilege[] =>
  Object.entries(RUN_RIGHTS).map(([collection, actions]) => ({
    resource: { db, collection },
    actions: [...actions],
  }));
