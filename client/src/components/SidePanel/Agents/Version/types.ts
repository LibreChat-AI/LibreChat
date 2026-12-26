import type {
  Agent,
  GraphEdge,
  AgentToolResources,
  AgentInstructionsPrompt,
  RestrictedAgentInstructionsPrompt,
} from 'librechat-data-provider';

export type VersionRecord = Record<string, any>;

type RestorableAgentFields = Omit<
  Partial<Agent>,
  | 'name'
  | 'description'
  | 'instructions'
  | 'instructionsPrompt'
  | 'artifacts'
  | 'tools'
  | 'edges'
  | 'tool_resources'
>;

export type AgentState =
  | (RestorableAgentFields & {
      name: string | null;
      description?: string | null;
      instructions?: string | null;
      /** Linked prompt group revision, or the restricted stub, backing `instructions`.
       * Two versions that differ only by this field must not compare as the same
       * state (see `isActiveVersion`). */
      instructionsPrompt?: AgentInstructionsPrompt | RestrictedAgentInstructionsPrompt | null;
      artifacts?: string | null;
      capabilities?: string[];
      tools?: string[];
      edges?: GraphEdge[];
      tool_resources?: AgentToolResources;
      [key: string]: unknown;
    })
  | null;

export type VersionWithId = {
  id: number;
  originalIndex: number;
  version: VersionRecord;
  isActive: boolean;
};

export type VersionContext = {
  versions: VersionRecord[];
  versionIds: VersionWithId[];
  currentAgent: AgentState;
  selectedAgentId: string;
  activeVersion: VersionRecord | null;
};

export interface AgentWithVersions extends RestorableAgentFields {
  name: string | null;
  description?: string | null;
  instructions?: string | null;
  instructionsPrompt?: AgentInstructionsPrompt | RestrictedAgentInstructionsPrompt | null;
  artifacts?: string | null;
  capabilities?: string[];
  tools?: string[];
  edges?: GraphEdge[];
  tool_resources?: AgentToolResources;
  versions?: Array<VersionRecord>;
  [key: string]: unknown;
}
