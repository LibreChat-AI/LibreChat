/** The MongoDB actions a run needs. Creating or dropping a collection or an index is never one. */
type Right =
  | 'find'
  | 'insert'
  | 'update'
  | 'remove'
  | 'listIndexes'
  | 'changeStream'
  | 'listCollections';

const READ: readonly Right[] = ['find'];
const CHANGE: readonly Right[] = ['find', 'update'];
const APPEND: readonly Right[] = ['find', 'insert', 'update'];
const WRITE: readonly Right[] = ['find', 'insert', 'update', 'remove'];

/**
 * What the process that executes runs may do in the database, by collection. MongoDB refuses it
 * everything that is not named here.
 */
export const RUN_RIGHTS: Readonly<Record<string, readonly Right[]>> = {
  /* Chats and what belongs to them. A chat a run created and could not use is taken back whole. */
  messages: WRITE,
  conversations: WRITE,
  files: WRITE,
  subagentcontents: WRITE,
  chatpublicationrepairs: [...WRITE, 'listIndexes'],
  messageDeletionJournal: ['find', 'update', 'remove', 'listIndexes'],
  conversationtags: CHANGE,
  chatprojects: CHANGE,
  sharedlinks: CHANGE,
  channelreplies: ['find', 'update', 'remove'],
  channelfeedbacks: ['find', 'update', 'remove'],
  channelfeedbackevents: ['find', 'update', 'remove'],
  channelruns: CHANGE,
  /* A run that may not use its person's access keeps its thread private itself. */
  channellanes: CHANGE,

  /* The state of runs. */
  agent_checkpoints: [...WRITE, 'listIndexes'],
  agent_checkpoint_writes: [...WRITE, 'listIndexes'],
  agent_checkpoint_stores: APPEND,
  generationWriteFences: [...WRITE, 'listIndexes'],
  resourcelocks: [...WRITE, 'listIndexes'],
  resourceLockClocks: APPEND,
  processpresences: WRITE,
  agentkeyruns: APPEND,
  storedresponses: ['find', 'update', 'remove'],
  responsescopes: APPEND,
  agenttriggerdeliveries: CHANGE,
  agenttriggerlanesequences: ['find', 'update', 'remove'],
  agentqueuedturns: WRITE,
  agentqueuedturnsequences: WRITE,
  schedules: CHANGE,
  scheduleruns: [...APPEND, 'listIndexes'],
  session_handoffs: CHANGE,

  /* Events that start runs, and the items a run follows. */
  agenteventsubscriptions: CHANGE,
  agenteventconnections: CHANGE,
  agenteventlogs: CHANGE,
  agenteventstops: ['find', 'listIndexes'],
  agenteventwatches: [...WRITE, 'listIndexes'],
  integrationaccounts: READ,

  /* What a run spends is written by the web process (`charge.ts`). */
  balances: READ,
  transactions: READ,
  runbudgets: ['insert', 'update'],
  itemusages: ['insert', 'update', 'remove'],
  usagecoverages: WRITE,

  /* Users without their secrets; `users` itself is refused. */
  run_users: READ,
  /* Who may do what. */
  groups: READ,
  roles: ['find', 'changeStream'],
  configs: READ,
  accessroles: READ,
  systemgrants: READ,
  aclentries: READ,
  agentapikeys: CHANGE,
  /* Deleted with a chat that could not be used. */
  toolapprovalgrants: ['remove'],

  /* What runs are made of, and what an agent can create or change for its user. */
  agents: WRITE,
  actions: READ,
  mcpservers: READ,
  mcpnames: READ,
  pluginauths: READ,
  prompts: READ,
  promptgroups: CHANGE,
  memoryentries: WRITE,
  codeenvironments: CHANGE,
  code_environment_tombstones: READ,
  skills: WRITE,
  skillfiles: WRITE,
  skillrevisions: WRITE,
  skilldeletions: APPEND,
  skilluploadintents: APPEND,
  listings: CHANGE,
  installs: ['find', 'remove'],
  artifacts: APPEND,
  artifactversions: WRITE,
  artifactblobs: APPEND,
  artifactlinks: READ,
  artifactreports: READ,
  /* Drawings on artifacts. A run reads them, and they last as long as the chats that name them. */
  artifactmarkups: ['find', 'update', 'remove'],
  auditlogs: ['find', 'insert', 'listIndexes'],

  /* Bans. */
  logs: READ,

  /* Looked at as the process starts. */
  playgroundStaging: READ,
  librechatCredentialMetadata: READ,
  __transaction_test__: READ,
};

export interface RunPrivilege {
  resource: { db: string; collection: string };
  actions: Right[];
}

/** The same as MongoDB's `createRole` takes it. */
export const createRunPrivileges = (db: string): RunPrivilege[] => [
  /* The definition of a view is listed with the collections. The process checks that of `run_users`. */
  { resource: { db, collection: '' }, actions: ['listCollections'] },
  ...Object.entries(RUN_RIGHTS).map(([collection, actions]) => ({
    resource: { db, collection },
    actions: [...actions],
  })),
];
