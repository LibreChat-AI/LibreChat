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
  getPersistedMcpDestination,
  planCodeSnapshotMounts,
} from './destinations';
import {
  OVERSIZED_CODE_FILES_CONTEXT_KEY,
  appendCodeFileContextLine,
  formatOversizedCodeFilesNote,
  getCodeFileContextLine,
  getCodeFileLocation,
  setOversizedCodeFilesContext,
} from './priming';
import { getCodeEnvUploadFilename } from './form';

/** Shared file state used by prompt construction and lazy provisioning. */
export interface ProvisionToolContext {
  provisionState?: ProvisionState;
  tool_resources?: AgentToolResources;
  /** Code API deployment this agent resolved, so uploads land where it will execute. */
  codeExecutionContext?: CodeExecutionRoute;
  /** Successful refs retained while another file in the same batch awaits retry. */
  pendingProvisionedCodeFiles?: CodeEnvFile[];
  /** Files skipped with HTTP 413 whose notice has not yet been delivered to a code tool result. */
  pendingOversizedCodeFiles?: TFile[];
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

/** Releases a previously reserved code destination when persistence fails or is aborted. */
export function releaseCodeFileDestination(
  context: ProvisionToolContext | undefined,
  fileId: string,
): void {
  context?.provisionState?.codeEnvDestinations?.delete(fileId);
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
    // An agent's frozen plan survives later discovery in other execution contexts, while
    // rejecting duplicate destinations within the agent's own advertised map.
    const ownAdvertised = createCodeDestinationSet();
    for (const name of snapshotMounts.values()) {
      reserveCodeDestination(ownAdvertised, name);
    }
    for (const [id, name] of state.codeEnvDestinations ?? []) {
      if (!queued.has(id)) continue;
      const snapshotDestination = snapshotMounts.get(id);
      if (snapshotDestination != null) {
        advertisedNames.set(id, snapshotDestination);
        continue;
      }
      if (!reserveCodeDestination(ownAdvertised, name)) continue;
      reserveCodeDestination(destinations, name);
      advertisedNames.set(id, name);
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
  // Persisted MCP transfer destinations were already advertised to the model and must survive
  // reload before the first code execution without being displaced by recency sorting.
  for (const [id, candidate] of queued) {
    if (advertisedNames.has(id) || liveNames.has(id)) continue;
    const persistedName = getPersistedMcpDestination(candidate.file);
    if (persistedName != null && reserveCodeDestination(destinations, persistedName)) {
      advertisedNames.set(id, persistedName);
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
                  getPersistedMcpDestination(file) ??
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

/**
 * Plans and retains a collision-free sandbox destination for a newly persisted file
 * (e.g. an MCP binary attachment) against live, queued, pending, and already-advertised
 * code destinations on the same route, so the path advertised to the model matches the
 * destination later uploaded by `planCodeFileUploads(..., { useAdvertisedNames: true })`.
 */
export function reserveCodeFileDestination({
  file,
  context,
  contexts,
  agentId,
  userId,
}: {
  file: TFile;
  context?: ProvisionToolContext;
  contexts?: Map<string, ProvisionToolContext> | Iterable<ProvisionToolContext>;
  agentId?: string;
  userId?: string;
}): string {
  const fallback = getCodeEnvUploadFilename(resolveSandboxFilename(file.filename, file.type));
  if (!context) {
    return fallback;
  }

  context.provisionState ??= {
    codeEnvFiles: [],
    vectorDBFiles: [],
    aliveFileIds: new Set(),
    agentScopedFileIds: new Set(),
  };
  const state = context.provisionState;
  state.codeEnvDestinations ??= new Map();

  const existing = state.codeEnvDestinations.get(file.file_id);
  if (existing) {
    return existing;
  }

  let allContexts: ProvisionToolContext[];
  if (contexts instanceof Map) {
    allContexts = [...contexts.values()];
  } else if (contexts) {
    allContexts = [...contexts];
  } else {
    allContexts = [context];
  }
  if (!allContexts.includes(context)) {
    allContexts.push(context);
  }

  // Lock existing queued files first so newcomers never displace already-queued destinations.
  if (state.codeEnvFiles.length > 0) {
    const priorUploads = planCodeFileUploads({
      context,
      contexts: allContexts,
      agentId,
      userId,
      useAdvertisedNames: true,
    });
    for (const upload of priorUploads) {
      if (!state.codeEnvDestinations.has(upload.file.file_id)) {
        state.codeEnvDestinations.set(upload.file.file_id, upload.destination);
      }
    }
  }

  const route = routeKey(context);
  const routeContexts = allContexts.filter((candidate) => routeKey(candidate) === route);
  const activeIds = new Set<string>();
  for (const candidate of routeContexts) {
    for (const entry of candidate.tool_resources?.execute_code?.files ?? []) {
      activeIds.add(entry.file_id);
    }
    for (const entry of candidate.provisionState?.codeEnvFiles ?? []) {
      activeIds.add(entry.file_id);
    }
    for (const entry of candidate.pendingProvisionedCodeFiles ?? []) {
      activeIds.add(entry.id);
    }
  }

  const syntheticPending: CodeEnvFile[] = [...(context.pendingProvisionedCodeFiles ?? [])];
  const addedPendingIds = new Set(syntheticPending.map((entry) => entry.id));
  for (const candidate of routeContexts) {
    for (const [id, name] of candidate.provisionState?.codeEnvDestinations ?? []) {
      if (id === file.file_id || activeIds.has(id) || addedPendingIds.has(id)) {
        continue;
      }
      addedPendingIds.add(id);
      syntheticPending.push({ id, name } as CodeEnvFile);
    }
  }

  const alreadyQueued = state.codeEnvFiles.some((entry) => entry.file_id === file.file_id);
  const probeContext: ProvisionToolContext = {
    ...context,
    pendingProvisionedCodeFiles: syntheticPending,
    provisionState: {
      ...state,
      codeEnvFiles: alreadyQueued ? state.codeEnvFiles : [...state.codeEnvFiles, file],
    },
  };
  const probeContexts = allContexts.map((candidate) =>
    candidate === context ? probeContext : candidate,
  );
  const planned = planCodeFileUploads({
    context: probeContext,
    contexts: probeContexts,
    agentId,
    userId,
    useAdvertisedNames: true,
  });
  const resolved =
    planned.find((upload) => upload.file.file_id === file.file_id)?.destination ?? fallback;
  state.codeEnvDestinations.set(file.file_id, resolved);
  return resolved;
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
    delete agent.dynamicToolContextMap[OVERSIZED_CODE_FILES_CONTEXT_KEY];
  }
  if (agent.fileConsumers?.executeCode !== true || !agent.provisionState) return;
  const described = agent.provisionState.describedFileIds;
  const tooLarge = (agent.provisionState.tooLargeCodeFiles ?? []).filter(
    (file) => !described?.has(file.file_id),
  );
  if (tooLarge.length > 0) {
    agent.dynamicToolContextMap ??= {};
    setOversizedCodeFilesContext(
      agent.dynamicToolContextMap,
      formatOversizedCodeFilesNote(tooLarge),
    );
  }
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
