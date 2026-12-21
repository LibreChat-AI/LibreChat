import type { IMongoFile } from '@librechat/data-schemas';
import type { AgentTurnScope, buildAgentScopedContext } from '../attachments';
import type { LateAgent } from '../instructions/run';
import type { AgentWithTools } from '../context';
import type { ChatContext } from './context';
import {
  collectFileIds,
  getTurnScopeEndpoint,
  assertTurnScopeLimits,
  buildTurnScopedAttachmentMap,
  buildAgentContextAttachmentsByAgentId,
} from '../attachments';
import { prepareLateAgents } from '../instructions/run';

/** The files that a chat client counts during one turn. Steering adds to them. */
interface TurnFiles {
  turnSharedAttachmentFiles?: IMongoFile[];
  turnAggregateOnlyAttachmentFiles?: IMongoFile[];
  turnHistoricalAttachmentIds?: ReadonlySet<string>;
  turnScopedAttachmentsByAgentId: Map<string, IMongoFile[]>;
  turnAttachmentEndpointsByAgentId: Map<string, { endpoint?: string | null }>;
}

interface ChatAgent extends AgentWithTools {
  endpoint?: string | null;
  agentContextAttachments?: IMongoFile[] | null;
  subagentAgentConfigs?: ChatAgent[];
  subagentGraphConfigs?: { memberConfigs: ChatAgent[] }[];
  lazySubagentConfigs?: LateAgent<ChatAgent>[];
}

interface LateFiles {
  /** Captured at the start: a subagent in the background can outlive the client's options. */
  scope: AgentTurnScope;
  sharedFiles: IMongoFile[];
  /** Both lists grow with the files of late agents. */
  scopedFiles: IMongoFile[];
  telemetryFiles: IMongoFile[];
  buildScopedContext: typeof buildAgentScopedContext;
}

/** Counts the files of late agents towards the turn's limits, then returns their text by agent. */
async function loadFiles(
  turn: TurnFiles,
  agents: ChatAgent[],
  { scope, sharedFiles, scopedFiles, telemetryFiles, buildScopedContext }: LateFiles,
): Promise<Map<string, string>> {
  const sharedAttachments = turn.turnSharedAttachmentFiles ?? sharedFiles;
  const sharedRunAttachmentIds = collectFileIds(sharedAttachments);
  const attachmentsByAgentId = buildAgentContextAttachmentsByAgentId(agents);
  const filesByAgentId = buildTurnScopedAttachmentMap({
    scope,
    agents,
    attachmentsByAgentId,
    sharedRunAttachmentIds,
  });
  const files = [...filesByAgentId.values()].flat();
  scopedFiles.push(...files);
  telemetryFiles.push(...files);
  assertTurnScopeLimits({
    scope,
    attachments: [
      ...sharedAttachments,
      ...(turn.turnAggregateOnlyAttachmentFiles ?? []),
      ...scopedFiles,
    ],
  });
  const endpointsByAgentId = new Map(agents.map(({ id, endpoint }) => [id, { endpoint }]));
  for (const [id, own] of filesByAgentId) turn.turnScopedAttachmentsByAgentId.set(id, own);
  for (const [id, own] of endpointsByAgentId) turn.turnAttachmentEndpointsByAgentId.set(id, own);
  return buildScopedContext({
    agentIds: agents.map(({ id }) => id).filter(Boolean),
    attachmentsByAgentId,
    sharedRunAttachmentIds,
    sharedAttachments,
    historicalFileIds: turn.turnHistoricalAttachmentIds,
    req: scope.req,
    endpoint: getTurnScopeEndpoint(scope),
    endpointType: scope.endpointType,
    endpointsByAgentId,
  });
}

/** Completes the subagents that a chat run only loads once the model calls them. */
export function prepareLateChatAgents(
  turn: TurnFiles,
  roots: (ChatAgent | null | undefined)[],
  {
    admit,
    collect,
    prepared,
    ...files
  }: LateFiles & {
    admit: ChatContext['admit'];
    prepared: (ChatAgent | null | undefined)[];
    collect: (agents: ChatAgent[]) => ChatAgent[];
  },
): void {
  prepareLateAgents(roots, {
    collect,
    prepared,
    prepare: async (agents) => {
      const texts = await loadFiles(turn, agents, files);
      await Promise.all(agents.map((agent) => admit(agent, texts.get(agent.id))));
    },
  });
}
