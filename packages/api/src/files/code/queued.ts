import {
  FileContext,
  getCodeEnvRefForProfile,
  resolveSandboxFilename,
} from 'librechat-data-provider';
import type { TFile, TurnFileConsumers, AgentToolResources } from 'librechat-data-provider';
import type { CodeEnvFile } from '@librechat/agents';
import type { CodeExecutionRoute } from '../provision/service';
import type { CodeExecutionContext } from '~/agents/execution';
import type { ProvisionState } from '~/agents/resources';
import {
  claimCodeDestination,
  createCodeDestinationSet,
  reserveCodeDestination,
  sortCodeFilesByDestinationPriority,
  selectCodeFileGenerations,
  getCodeFileDestination,
  planCodeSnapshotMounts,
} from './destinations';
import { appendCodeFileContextLine, getCodeFileContextLine, getCodeFileLocation } from './priming';
import { getCodeEnvUploadFilename } from './form';

/** Shared file state used by prompt construction and lazy provisioning. */
export interface ProvisionToolContext {
  provisionState?: ProvisionState;
  tool_resources?: AgentToolResources;
  /** Code API deployment this agent resolved, so uploads land where it will execute. */
  codeExecutionContext?: CodeExecutionRoute;
  /** Successful refs retained while another file in the same batch awaits retry. */
  pendingProvisionedCodeFiles?: CodeEnvFile[];
  /** Files a tool produced earlier in this run, such as a generated image, possibly still
   *  being saved. The next code call queues them for upload with the agent's other inputs. */
  generatedFiles?: Array<Promise<TFile | null | undefined>>;
}

export interface CodeFileAgent extends ProvisionToolContext {
  id: string;
  fileConsumers?: TurnFileConsumers;
  codeExecutionContext?: CodeExecutionContext;
  dynamicToolContextMap?: Record<string, unknown>;
}

interface CodeFileUpload {
  file: TFile;
  destination: string;
}

function routeKey(context: ProvisionToolContext): string {
  return (
    context.codeExecutionContext?.executionRouteKey ??
    context.codeExecutionContext?.executionProfile ??
    'default'
  );
}

/** Uses the same destination plan before inference and when files are uploaded lazily. */
export function planCodeFileUploads({
  context,
  contexts,
  agentId,
  userId,
  useAdvertisedNames = false,
}: {
  context: ProvisionToolContext;
  contexts: Iterable<ProvisionToolContext>;
  agentId?: string;
  userId?: string;
  useAdvertisedNames?: boolean;
}): CodeFileUpload[] {
  const state = context.provisionState;
  if (!state?.codeEnvFiles.length) return [];
  const route = routeKey(context);
  const routeContexts = [...contexts].filter((candidate) => routeKey(candidate) === route);
  if (!routeContexts.includes(context)) routeContexts.push(context);
  const queuedIds = new Set(state.codeEnvFiles.map((file) => file.file_id));
  const liveFiles = context.tool_resources?.execute_code?.files ?? [];
  const privateIds = new Set<string>();
  const queued = new Map<string, { file: TFile; recoveryName?: string; advertisedName?: string }>();
  for (const candidate of routeContexts) {
    for (const id of candidate.provisionState?.agentScopedFileIds ?? []) privateIds.add(id);
    for (const file of candidate.provisionState?.codeEnvFiles ?? []) {
      if (queued.has(file.file_id)) continue;
      queued.set(file.file_id, {
        file,
        recoveryName: candidate.provisionState?.codeEnvRecoveryNames?.get(file.file_id)?.name,
        advertisedName: candidate.provisionState?.codeEnvDestinations?.get(file.file_id),
      });
    }
  }

  const confirmedNames = new Set<string>();
  const files = selectCodeFileGenerations(
    [...state.codeEnvFiles, ...liveFiles.filter((file) => !queuedIds.has(file.file_id))],
    privateIds,
    route,
  ).files.filter((file): file is TFile => {
    if (!file) return false;
    if (file.context === FileContext.execute_code_snapshot) return true;
    const ref = getCodeEnvRefForProfile(file.metadata, route);
    const recovery = state.codeEnvRecoveryNames?.get(file.file_id);
    const entityId = state.agentScopedFileIds.has(file.file_id) ? agentId : undefined;
    const isTargetScope =
      ref != null && ref.kind === (entityId ? 'agent' : 'user') && ref.id === (entityId ?? userId);
    let storedName = recovery?.isTargetScope ? recovery.name : undefined;
    if (isTargetScope) storedName = ref?.sandboxFilename;
    // Equal stored paths identify superseded content; prefix conflicts remain separate inputs.
    if (storedName == null) return true;
    if (confirmedNames.has(storedName)) return false;
    confirmedNames.add(storedName);
    return true;
  });

  const destinations = createCodeDestinationSet();
  const snapshotMounts = planCodeSnapshotMounts(
    [...queued.values()].map((candidate) => candidate.file).concat(liveFiles),
    privateIds,
    route,
    state.codeEnvDestinations,
  );
  for (const name of snapshotMounts.values()) reserveCodeDestination(destinations, name);
  const liveNames = new Map<string, string>();
  const reserveLiveFiles = (candidate: ProvisionToolContext): void => {
    const candidateQueuedIds = new Set(
      candidate.provisionState?.codeEnvFiles.map((file) => file.file_id),
    );
    const live = candidate.tool_resources?.execute_code?.files ?? [];
    const winners = new Set(
      selectCodeFileGenerations(
        [...(candidate.provisionState?.codeEnvFiles ?? []), ...live],
        privateIds,
        route,
      ).files.flatMap((file) => (file ? [file.file_id] : [])),
    );
    for (const file of live) {
      if (candidateQueuedIds.has(file.file_id) || !winners.has(file.file_id)) continue;
      const name =
        file.context === FileContext.execute_code_snapshot
          ? getCodeFileDestination(file, route)
          : (getCodeEnvRefForProfile(file.metadata, route)?.sandboxFilename ??
            candidate.provisionState?.codeEnvDestinations?.get(file.file_id) ??
            resolveSandboxFilename(file.filename, file.type));
      if (reserveCodeDestination(destinations, name) && !liveNames.has(file.file_id)) {
        liveNames.set(file.file_id, name);
      }
    }
  };
  // Foreign live paths can be reused only after this agent's immutable mounts claim theirs.
  reserveLiveFiles(context);
  for (const candidate of routeContexts) {
    if (candidate !== context) reserveLiveFiles(candidate);
  }
  for (const file of context.pendingProvisionedCodeFiles ?? []) {
    claimCodeDestination(destinations, file.name, file.id);
  }

  const queuedFiles = files.filter((file) => queuedIds.has(file.file_id));
  const selected = new Map(queuedFiles.map((file) => [file.file_id, file]));
  const advertisedNames = new Map<string, string>();
  if (useAdvertisedNames) {
    // An agent's frozen plan survives later discovery in other execution contexts.
    for (const [id, name] of state.codeEnvDestinations ?? []) {
      if (!queued.has(id)) continue;
      const destination = snapshotMounts.get(id) ?? name;
      reserveCodeDestination(destinations, destination);
      advertisedNames.set(id, destination);
    }
    // Inherited paths are hints until checked against this agent's live mounts.
    for (const [id, candidate] of queued) {
      if (advertisedNames.has(id) || liveNames.has(id)) continue;
      const name = candidate.advertisedName;
      if (name != null && reserveCodeDestination(destinations, name)) {
        advertisedNames.set(id, name);
      }
    }
  }
  const uploads: CodeFileUpload[] = [];
  // Assign across the route's queued inputs, but expose only this agent's selected files.
  for (const file of sortCodeFilesByDestinationPriority(
    [...queued.values()].map((candidate) => candidate.file),
    privateIds,
  )) {
    if (!file) continue;
    const candidate = queued.get(file.file_id);
    const destination =
      snapshotMounts.get(file.file_id) ??
      advertisedNames.get(file.file_id) ??
      liveNames.get(file.file_id) ??
      claimCodeDestination(
        destinations,
        getCodeEnvUploadFilename(
          resolveSandboxFilename(
            file.context === FileContext.execute_code_snapshot
              ? getCodeFileDestination(file, route)
              : (getCodeEnvRefForProfile(file.metadata, route)?.sandboxFilename ??
                  candidate?.recoveryName ??
                  file.filename),
            file.type,
          ),
        ),
        file.file_id,
      );
    const selectedFile = selected.get(file.file_id);
    if (selectedFile) uploads.push({ file: selectedFile, destination });
  }
  return uploads;
}

/** `dynamicToolContextMap` key of the code files queued for this turn. */
export const QUEUED_CODE_FILES_CONTEXT_KEY = 'queued_code_files';

/** Adds metadata independently of extracted text, using only already-authorized file queues. */
export function prepareQueuedCodeFileContext(
  agent: CodeFileAgent,
  contexts: Iterable<ProvisionToolContext>,
  userId?: string,
  useAdvertisedNames = false,
): void {
  if (agent.dynamicToolContextMap) {
    delete agent.dynamicToolContextMap[QUEUED_CODE_FILES_CONTEXT_KEY];
  }
  if (agent.fileConsumers?.executeCode !== true || !agent.provisionState) return;
  const uploads = planCodeFileUploads({
    context: agent,
    contexts,
    agentId: agent.id,
    userId,
    useAdvertisedNames,
  });
  agent.provisionState.codeEnvDestinations = new Map(
    uploads.map(({ file, destination }) => [file.file_id, destination]),
  );
  const location = getCodeFileLocation(agent.codeExecutionContext);
  let context = '';
  const described = agent.provisionState.describedFileIds;
  for (const { file, destination } of uploads) {
    if (described?.has(file.file_id)) continue;
    context = appendCodeFileContextLine(
      context,
      getCodeFileContextLine(file, agent.provisionState.agentScopedFileIds, destination, location),
      location,
    );
  }
  if (!context) return;
  agent.dynamicToolContextMap ??= {};
  agent.dynamicToolContextMap[QUEUED_CODE_FILES_CONTEXT_KEY] =
    `${context}\nFiles are staged at these paths on demand for code execution. ` +
    'You can read or edit them even when their extracted text is already in context.';
}
