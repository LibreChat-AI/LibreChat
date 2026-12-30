import {
  Tools,
  EToolResources,
  getCodeEnvRefs,
  getCodeEnvRefForProfile,
} from 'librechat-data-provider';
import type { CodeEnvFile, SubagentExecutionContext } from '@librechat/agents';
import type { Agent, TFile } from 'librechat-data-provider';
import type {
  TLoadCodeApiKey,
  TCheckSessionsAlive,
  THasEntityEmbeddings,
  TFilterFilesByAgentAccess,
  TAdoptLegacySearchEmbeddings,
} from '~/agents/resources';
import type { ProvisionCallbackDeps, ProvisionToolContext } from '~/files/provision/callback';
import type { ToolEndCallback, ToolEndCallbackMetadata } from '~/agents/handlers';
import type { RunFileSession, RunFileSessionDeps } from './session';
import type { CodeExecutionContext } from '~/agents/execution';
import type { ServerRequest } from '~/types';
import {
  getCodeFileDestination,
  sortCodeFilesByDestinationPriority,
} from '~/files/code/destinations';
import { isCodeFileToolName, isCodeArtifactToolOutput, isRunFileCodeTool } from '~/agents/tools';
import { isUnsharedMember, RunFileAccessError, UNSHARED_AGENT } from './members';
import { createProvisionFilesCallback } from '~/files/provision/callback';
import { assertModelBoundContent } from '~/middleware/modelBoundContent';
import { addFileToResource, primeResources } from '~/agents/resources';
import { mergeCodeFilesIntoContext } from '~/agents/codeFilesSession';
import { filterFilesByEndpointRuntimeConfig } from '~/files/filter';
import { resolveResendToolResources } from '~/agents/initialize';
import { CodeWorkspaceSelectionError } from '~/code/errors';
import { getMCPFileArtifacts } from '~/mcp/fileTransfer';
import { createToolPreparation } from '../preparation';
import { toCodeEnvFile } from '~/files/code/priming';
import { createRunFileSession } from './session';

export interface RunFileToolContext extends ProvisionToolContext {
  agent?: Agent;
  codeEnvAvailable?: boolean;
  codeExecutionContext?: CodeExecutionContext;
}

export interface RunFileHost<TContext extends RunFileToolContext = RunFileToolContext> {
  session: RunFileSession;
  getContext: (
    agentId: string,
    executionContext?: SubagentExecutionContext,
  ) => TContext | undefined;
  provision: (
    toolNames: string[],
    agentId: string,
    signal: AbortSignal,
    executionContext?: SubagentExecutionContext,
  ) => Promise<CodeEnvFile[] | undefined>;
  /** Used immediately after the handler has authorized the current tool batch. */
  provisionPrepared: (
    toolNames: string[],
    agentId: string,
    signal: AbortSignal,
    executionContext?: SubagentExecutionContext,
  ) => Promise<CodeEnvFile[] | undefined>;
  deliverToolEnd: (
    callback: ToolEndCallback,
    data: Parameters<ToolEndCallback>[0],
    metadata: ToolEndCallbackMetadata,
  ) => Promise<void>;
}

class RunFileEnvironmentChangedError extends Error {
  constructor() {
    super('The shared-file execution environment changed during this run.');
    this.name = 'RunFileEnvironmentChangedError';
  }
}

/** Whether each workspace that both contexts name is the same directory on the computer. */
function hasSameCheckouts(resolved: CodeExecutionContext, shared: CodeExecutionContext): boolean {
  const primary = resolved.codeWorkspace;
  if (primary == null || shared.codeWorkspace == null) return true;
  if (primary.workspaceId !== shared.codeWorkspace.workspaceId) return false;
  const held = new Map(
    [shared.codeWorkspace, ...(shared.additionalCodeWorkspaces ?? [])].map((root) => [
      root.workspaceId,
      root.workspaceInstanceId,
    ]),
  );
  return [primary, ...(resolved.additionalCodeWorkspaces ?? [])].every(
    (root) =>
      !held.has(root.workspaceId) || held.get(root.workspaceId) === root.workspaceInstanceId,
  );
}

/**
 * Overrides only the session identity; deployments and credentials remain host-resolved. An
 * attached computer matches only as the agent's own: `prepareAgent` refuses one for a subagent
 * before a shared context can hold it.
 */
export function resolveRunFileCodeExecutionContext(
  resolved: CodeExecutionContext,
  shared?: CodeExecutionContext,
): CodeExecutionContext {
  if (shared == null) return resolved;
  if (
    resolved.baseUrl !== shared.baseUrl ||
    resolved.executionProfile !== shared.executionProfile ||
    resolved.executionRouteKey !== shared.executionRouteKey ||
    resolved.environmentId !== shared.environmentId ||
    resolved.bridgeWorkerId !== shared.bridgeWorkerId ||
    resolved.environmentType !== shared.environmentType ||
    !hasSameCheckouts(resolved, shared)
  ) {
    throw new RunFileEnvironmentChangedError();
  }
  return {
    ...resolved,
    codeSessionKey: shared.codeSessionKey,
    runtimeSessionHint: shared.runtimeSessionHint,
  };
}

/**
 * The agent record that a tool batch derives its code route from. A tool loader can hold a record
 * whose tool list is not the one the run started with, as for a side-by-side agent or a run under a
 * grant, so whether it has the code tool follows what the start decided.
 */
export function getRunFileAgent<T extends Pick<Agent, 'tools'>>(
  agent: T | undefined,
  started?: { codeEnvAvailable?: boolean },
): T | undefined {
  if (agent == null || started?.codeEnvAvailable == null) return agent;
  const hasCode = agent.tools?.includes(Tools.execute_code) === true;
  if (hasCode === started.codeEnvAvailable) return agent;
  return { ...agent, tools: started.codeEnvAvailable ? [Tools.execute_code] : [] };
}

/**
 * Where the tools of one batch run. In a shared-file run only a batch with code tools derives its
 * route again, and a route that is no longer the run's refuses those tools rather than the batch.
 */
export async function resolveRunFileBatchRoute({
  toolNames,
  shared,
  signal,
  resolve,
}: {
  toolNames: readonly string[];
  shared?: CodeExecutionContext;
  signal?: AbortSignal;
  resolve: () => Promise<CodeExecutionContext>;
}): Promise<{ context?: CodeExecutionContext; unavailable?: ReadonlyMap<string, string> }> {
  const names = toolNames.filter(isRunFileCodeTool);
  if (shared && names.length === 0) return { context: { ...shared } };
  try {
    return { context: resolveRunFileCodeExecutionContext(await resolve(), shared) };
  } catch (error) {
    const fallback = shared
      ? 'The shared-file execution environment could not be confirmed.'
      : 'The code environment is unavailable.';
    const reason =
      error instanceof RunFileEnvironmentChangedError ||
      error instanceof CodeWorkspaceSelectionError
        ? error.message
        : fallback;
    const { refuse, unavailable } = createToolPreparation(signal);
    refuse(names, error, reason);
    return { context: shared && { ...shared }, unavailable };
  }
}

export function createRunFileHost<TContext extends RunFileToolContext>({
  req,
  contexts,
  createdAt,
  inputFileIds,
  getInputs,
  loadFiles,
  filterFiles,
  validateMessages,
  encodeMessages,
  listPublications,
  snapshots,
  publish,
  emit,
  audit,
  provisioning,
}: {
  req: ServerRequest;
  contexts: Map<string, TContext>;
  createdAt: number;
  inputFileIds: ReadonlySet<string>;
  getInputs: () => readonly TFile[];
  loadFiles: (fileIds: string[]) => Promise<TFile[]>;
  filterFiles: TFilterFilesByAgentAccess;
  validateMessages: RunFileSessionDeps['validateMessages'];
  encodeMessages: RunFileSessionDeps['encodeMessages'];
  listPublications: RunFileSessionDeps['listPublications'];
  snapshots: RunFileSessionDeps['snapshots'];
  publish: RunFileSessionDeps['publish'];
  emit: RunFileSessionDeps['emit'];
  audit?: RunFileSessionDeps['audit'];
  provisioning: Pick<
    ProvisionCallbackDeps,
    | 'fileStorage'
    | 'uploadRegistry'
    | 'provisionToCodeEnv'
    | 'provisionToVectorDB'
    | 'updateFile'
    | 'updateCodeEnvRef'
    | 'addEmbeddedEntity'
  > & {
    /** Lets setup files whose namespace is unrecorded be confirmed instead of embedded again. */
    hasEntityEmbeddings?: THasEntityEmbeddings;
    adoptLegacySearchEmbeddings?: TAdoptLegacySearchEmbeddings;
    /** Finds an expired reference before a subagent is given it, so the file is uploaded again. */
    checkSessionsAlive?: TCheckSessionsAlive;
    loadCodeApiKey?: TLoadCodeApiKey;
  };
}): RunFileHost<TContext> {
  const user = req.user;
  if (user == null) throw new Error('Run file sharing requires an authenticated user.');
  const executionContexts = new Map<string, TContext>();
  const prepared = new Map<
    string,
    {
      revision: number;
      signature: string;
      files: Map<string, TFile>;
      setupFiles: Map<string, TFile>;
      loadedSetupIds: Set<string>;
    }
  >();
  const provisioningCallbacks = new Map<string, ReturnType<typeof createProvisionFilesCallback>>();
  const operations = new Map<string, Promise<unknown>>();

  /** Priming and tool provisioning both mutate these queues. Other executions, even of
   * the same configured agent, have independent queues and can make progress together. */
  function serialize<T>(key: string, signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
    const previous = operations.get(key) ?? Promise.resolve();
    const current = previous
      .catch(() => undefined)
      .then(() => {
        signal.throwIfAborted();
        return operation();
      });
    operations.set(key, current);
    const release = () => {
      if (operations.get(key) === current) operations.delete(key);
    };
    void current.then(release, release);
    return current;
  }

  function retainContext(key: string, agentId: string, context: TContext): void {
    executionContexts.set(key, context);
    if (!provisioningCallbacks.has(key)) {
      provisioningCallbacks.set(
        key,
        createProvisionFilesCallback({
          req,
          agentToolContexts: new Map([[agentId, context]]),
          ...provisioning,
        }),
      );
    }
  }
  const session = createRunFileSession({
    policy: req.config?.endpoints?.agents?.fileSharing,
    capabilities: req.config?.endpoints?.agents?.capabilities ?? [],
    userId: user.id,
    tenantId: user.tenantId,
    createdAt,
    inputFileIds,
    getInputs,
    getAgent: (agentId) => contexts.get(agentId)?.agent,
    listPublications,
    snapshots,
    publish,
    emit,
    audit,
    validateMessages,
    encodeMessages,
    prepareAgent: async ({ actor, files, revision, sessionKey, signal }) => {
      const key = JSON.stringify(actor);
      await serialize(key, signal, async () => {
        const previous = prepared.get(key);
        // Snapshots are numbered before their asynchronous reads. A late older read
        // cannot restore a removed grant or replace a newer actor's queues.
        if (previous != null && revision <= previous.revision) return;
        const source = contexts.get(actor.agentId);
        if (!source?.agent)
          throw new RunFileAccessError('The shared-file agent is no longer available.');
        const isRoot = actor.executionId === session.actorFor(actor.agentId).executionId;
        if (!isRoot && isUnsharedMember(source.codeExecutionContext)) {
          throw new RunFileAccessError(UNSHARED_AGENT);
        }
        const screen = (candidates: TFile[], consumedBytes = 0): TFile[] => {
          const admitted = filterFilesByEndpointRuntimeConfig(req.config, {
            files: candidates,
            endpoint: source.agent!.endpoint ?? source.agent!.provider ?? 'agents',
            preserveTextSources: true,
            consumedBytes,
          });
          if (admitted.length !== candidates.length) {
            throw new Error('A shared file is not supported by the receiving agent.');
          }
          assertModelBoundContent({ filters: req.config?.filters, files: admitted });
          return admitted;
        };
        const signature = JSON.stringify(files.map((file) => file.file_id).sort());
        const existingContext = executionContexts.get(key);
        if (isRoot) {
          // The root already passed normal conversation authorization and priming.
          // Sharing only limits what descendants inherit; its own historical files,
          // pending uploads and runtime session must survive activation and refresh.
          const context = existingContext ?? source;
          const existingFiles = new Map(
            [
              ...Object.values(context.tool_resources ?? {}).flatMap(
                (resource) => resource?.files ?? [],
              ),
              ...(context.provisionState?.codeEnvFiles ?? []),
              ...(context.provisionState?.vectorDBFiles ?? []),
              ...(previous?.files.values() ?? []),
            ].map((file) => [file.file_id, file]),
          );
          const currentIds = new Set(files.map((file) => file.file_id));
          let consumedBytes = 0;
          for (const file of existingFiles.values()) {
            if (!currentIds.has(file.file_id) && !previous?.files.has(file.file_id)) {
              consumedBytes += file.bytes;
            }
          }
          screen(files, consumedBytes);
          if (previous?.signature === signature) {
            previous.revision = revision;
            return;
          }
          const currentFiles = files.map(
            (file) => existingFiles.get(file.file_id) ?? structuredClone(file),
          );
          const removed = new Set(
            [...(previous?.files.keys() ?? [])].filter((id) => !currentIds.has(id)),
          );
          const added = currentFiles.filter((file) => !existingFiles.has(file.file_id));
          const primed = await primeResources({
            req,
            appConfig: req.config,
            agentId: actor.agentId,
            uploadRegistry: provisioning.uploadRegistry,
            attachments: Promise.resolve(added),
            requestFileSet: new Set(added.map((file) => file.file_id)),
            tool_resources: undefined,
            getFiles: async () => [],
            enabledToolResources: resolveResendToolResources({
              tools: source.agent.tools ?? [],
              codeEnvAvailable: source.codeEnvAvailable === true,
            }),
            codeRouteKey:
              context.codeExecutionContext?.executionRouteKey ??
              context.codeExecutionContext?.executionProfile,
            codeBaseUrl: context.codeExecutionContext?.baseUrl,
          });
          signal.throwIfAborted();
          const resources = context.tool_resources ?? {};
          for (const resource of Object.values(resources)) {
            if (resource?.files)
              resource.files = resource.files.filter((file: TFile) => !removed.has(file.file_id));
            if (resource?.file_ids)
              resource.file_ids = resource.file_ids.filter((id: string) => !removed.has(id));
          }
          const processedResourceFiles = new Set<string>();
          for (const [type, resource] of Object.entries(primed.tool_resources ?? {})) {
            for (const file of resource?.files ?? [])
              addFileToResource({
                file,
                resourceType: type as EToolResources,
                tool_resources: resources,
                processedResourceFiles,
              });
          }
          context.tool_resources = resources;
          const state = context.provisionState ?? primed.provisionState;
          if (state) {
            const merge = (existing: TFile[], incoming: TFile[]) => [
              ...new Map(
                [...existing.filter((file) => !removed.has(file.file_id)), ...incoming].map(
                  (file) => [file.file_id, file],
                ),
              ).values(),
            ];
            const incomingCodeEnv = primed.provisionState?.codeEnvFiles ?? [];
            const incomingTooLarge = primed.provisionState?.tooLargeCodeFiles ?? [];
            const incomingTooLargeIds = new Set(incomingTooLarge.map((file) => file.file_id));
            const refreshedAvailableIds = new Set([
              ...incomingCodeEnv.map((file) => file.file_id),
              ...(primed.tool_resources?.execute_code?.files ?? []).map((file) => file.file_id),
            ]);
            const retainedTooLarge = (state.tooLargeCodeFiles ?? []).filter(
              (file) => !removed.has(file.file_id) && !refreshedAvailableIds.has(file.file_id),
            );
            const priorTooLargeIds = new Set(retainedTooLarge.map((file) => file.file_id));
            const newTooLarge = incomingTooLarge.filter(
              (file) => !priorTooLargeIds.has(file.file_id),
            );
            state.codeEnvFiles = merge(
              state.codeEnvFiles.filter((file) => !incomingTooLargeIds.has(file.file_id)),
              incomingCodeEnv,
            );
            state.vectorDBFiles = merge(
              state.vectorDBFiles,
              primed.provisionState?.vectorDBFiles ?? [],
            );
            state.refusedVectorFiles = state.refusedVectorFiles?.filter(
              ({ file }) => !removed.has(file.file_id),
            );
            const mergedTooLarge = merge(retainedTooLarge, incomingTooLarge);
            state.tooLargeCodeFiles = mergedTooLarge.length > 0 ? mergedTooLarge : undefined;
            if (newTooLarge.length > 0 || context.pendingOversizedCodeFiles) {
              const retainedPending = (context.pendingOversizedCodeFiles ?? []).filter(
                (file) => !removed.has(file.file_id) && !refreshedAvailableIds.has(file.file_id),
              );
              const mergedPending = merge(retainedPending, newTooLarge);
              context.pendingOversizedCodeFiles =
                mergedPending.length > 0 ? mergedPending : undefined;
            }
            context.provisionState = state;
          }
          const removedCodeIds = new Set(
            [...removed].flatMap((id) =>
              getCodeEnvRefs(previous?.files.get(id)?.metadata).map(([, ref]) => ref.file_id),
            ),
          );
          context.pendingProvisionedCodeFiles = context.pendingProvisionedCodeFiles?.filter(
            (file) => !removedCodeIds.has(file.id),
          );
          retainContext(key, actor.agentId, context);
          prepared.set(key, {
            revision,
            signature,
            files: new Map(currentFiles.map((file) => [file.file_id, file])),
            setupFiles: new Map(),
            loadedSetupIds: new Set(),
          });
          return;
        }
        screen(files);
        const codeExecutionContext =
          source.codeExecutionContext == null
            ? undefined
            : resolveRunFileCodeExecutionContext(source.codeExecutionContext, {
                ...source.codeExecutionContext,
                codeSessionKey: sessionKey,
                runtimeSessionHint: sessionKey,
              });
        if (codeExecutionContext && existingContext?.codeExecutionContext) {
          resolveRunFileCodeExecutionContext(
            codeExecutionContext,
            existingContext.codeExecutionContext,
          );
        }
        if (previous?.signature === signature) {
          previous.revision = revision;
          return;
        }
        // Unified input records are immutable for this run. Keep this actor's local
        // provisioning results, which may be newer than a manifest or database read.
        const currentFiles = files.map(
          (file) => previous?.files.get(file.file_id) ?? structuredClone(file),
        );
        const setupFiles = previous?.setupFiles ?? new Map<string, TFile>();
        const loadedSetupIds = previous?.loadedSetupIds ?? new Set<string>();
        const admittedSetupIds = new Set<string>();
        let failed: { error: unknown } | undefined;
        const ready: TFile[] = [];
        const primed = await primeResources({
          req,
          appConfig: req.config,
          agentId: actor.agentId,
          uploadRegistry: provisioning.uploadRegistry,
          attachments: Promise.resolve(currentFiles),
          requestFileSet: new Set(currentFiles.map((file) => file.file_id)),
          tool_resources: source.agent.tool_resources,
          hasEntityEmbeddings: provisioning.hasEntityEmbeddings,
          adoptLegacySearchEmbeddings: provisioning.adoptLegacySearchEmbeddings,
          enabledToolResources: resolveResendToolResources({
            tools: source.agent.tools ?? [],
            codeEnvAvailable: source.codeEnvAvailable === true,
          }),
          getFiles: async (filter) => {
            try {
              const ids = (filter as { file_id: { $in: string[] } }).file_id.$in;
              const missing = ids.filter((id) => !loadedSetupIds.has(id));
              if (missing.length > 0) {
                const loaded = await loadFiles(missing);
                const requested = new Set(missing);
                for (const file of loaded) {
                  if (requested.has(file.file_id))
                    setupFiles.set(file.file_id, structuredClone(file));
                }
                for (const id of missing) loadedSetupIds.add(id);
              }
              return ids.flatMap((id) => {
                const file = setupFiles.get(id);
                return file ? [file] : [];
              });
            } catch (error) {
              failed = { error };
              throw error;
            }
          },
          filterFiles: async (params) => {
            try {
              return await filterFiles(params);
            } catch (error) {
              failed = { error };
              throw error;
            }
          },
          codeRouteKey:
            codeExecutionContext?.executionRouteKey ?? codeExecutionContext?.executionProfile,
          codeBaseUrl: codeExecutionContext?.baseUrl,
          codeExecutionProfile: codeExecutionContext?.executionProfile,
          codeBridgeWorkerId: codeExecutionContext?.bridgeWorkerId,
          checkSessionsAlive: provisioning.checkSessionsAlive,
          loadCodeApiKey: provisioning.loadCodeApiKey,
          onReadyCodeFile: (file) => ready.push(file),
          screenPersistentFiles: (candidates) => {
            try {
              const candidateIds = new Set(candidates.map((file) => file.file_id));
              const consumedBytes = currentFiles.reduce(
                (total, file) => total + (candidateIds.has(file.file_id) ? 0 : file.bytes),
                0,
              );
              const admitted = screen(candidates, consumedBytes);
              for (const file of admitted) admittedSetupIds.add(file.file_id);
              return admitted;
            } catch (error) {
              failed = { error };
              throw error;
            }
          },
        });
        // primeResources supports a best-effort legacy caller. A shared-file host
        // must fail closed when its authorized resource load or policy check fails.
        if (failed) throw failed.error;
        signal.throwIfAborted();
        const admittedIds = new Set([
          ...currentFiles.map((file) => file.file_id),
          ...admittedSetupIds,
        ]);
        for (const resource of Object.values(primed.tool_resources ?? {})) {
          if (resource?.file_ids) {
            resource.file_ids = resource.file_ids.filter((id: string) => admittedIds.has(id));
          }
        }
        const provisionState =
          primed.provisionState ??
          (existingContext?.provisionState
            ? {
                ...existingContext.provisionState,
                codeEnvFiles: [],
                vectorDBFiles: [],
                codeEnvRecoveryNames: undefined,
              }
            : undefined);
        if (provisionState) {
          provisionState.agentScopedFileIds = admittedSetupIds;
          /* Publication refreshes the same turn. Keep refusals only for files still shared
           * with this actor, and do not upload them again with the new files. */
          const refused = existingContext?.provisionState?.refusedVectorFiles;
          if (refused?.length) {
            provisionState.refusedVectorFiles = refused.filter(({ file }) =>
              admittedIds.has(file.file_id),
            );
            const ids = new Set(refused.map(({ file }) => file.file_id));
            provisionState.vectorDBFiles = provisionState.vectorDBFiles.filter(
              (file) => !ids.has(file.file_id),
            );
          }
          const destinations = new Map<string, string>();
          for (const planned of [
            source.provisionState?.codeEnvDestinations,
            existingContext?.provisionState?.codeEnvDestinations,
          ]) {
            for (const [fileId, destination] of planned ?? []) {
              if (admittedIds.has(fileId)) destinations.set(fileId, destination);
            }
          }
          provisionState.codeEnvDestinations = destinations;
        }
        /* A child sees only the files it was granted, so the producer's late uploads and
         * generated files stay with the context that holds them. */
        const priorChildTooLargeIds = new Set(
          (existingContext?.provisionState?.tooLargeCodeFiles ?? []).map((file) => file.file_id),
        );
        const context: TContext = existingContext ?? {
          ...source,
          pendingProvisionedCodeFiles: undefined,
          pendingOversizedCodeFiles: undefined,
          generatedFiles: undefined,
        };
        context.tool_resources = primed.tool_resources;
        context.provisionState = provisionState;
        context.codeExecutionContext = codeExecutionContext;
        /* This execution's code session starts empty and lazy provisioning skips a file that
         * already has a reference, so its first code call has to be given those here. */
        const routeKey =
          codeExecutionContext?.executionRouteKey ??
          codeExecutionContext?.executionProfile ??
          'default';
        const stored = sortCodeFilesByDestinationPriority(ready, admittedSetupIds).flatMap(
          (file) => {
            if (!file) return [];
            const ref = getCodeEnvRefForProfile(file.metadata, routeKey);
            /* The merge below refuses the whole list when its first entry names no session. */
            return ref?.storage_session_id && ref.file_id
              ? [toCodeEnvFile(ref, getCodeFileDestination(file, routeKey))]
              : [];
          },
        );
        if (stored.length > 0) {
          context.provisionState ??= {
            codeEnvFiles: [],
            vectorDBFiles: [],
            aliveFileIds: new Set(),
            agentScopedFileIds: admittedSetupIds,
          };
        }
        const newChildTooLarge = (primed.provisionState?.tooLargeCodeFiles ?? []).filter(
          (file) => !priorChildTooLargeIds.has(file.file_id),
        );
        if (newChildTooLarge.length > 0 || context.pendingOversizedCodeFiles) {
          const retainedPending = (context.pendingOversizedCodeFiles ?? []).filter((file) =>
            admittedIds.has(file.file_id),
          );
          const mergedPending = [
            ...new Map(
              [...retainedPending, ...newChildTooLarge].map((file) => [file.file_id, file]),
            ).values(),
          ];
          context.pendingOversizedCodeFiles = mergedPending.length > 0 ? mergedPending : undefined;
        }
        if (context.pendingProvisionedCodeFiles) {
          const currentCodeIds = new Set(
            [
              ...currentFiles,
              ...[...admittedSetupIds].flatMap((id) => setupFiles.get(id) ?? []),
            ].flatMap((file) => getCodeEnvRefs(file.metadata).map(([, ref]) => ref.file_id)),
          );
          context.pendingProvisionedCodeFiles = context.pendingProvisionedCodeFiles.filter((file) =>
            currentCodeIds.has(file.id),
          );
        }
        if (stored.length > 0) {
          context.pendingProvisionedCodeFiles = mergeCodeFilesIntoContext(undefined, [
            ...(context.pendingProvisionedCodeFiles ?? []),
            ...stored,
          ])?.files;
        }
        retainContext(key, actor.agentId, context);
        prepared.set(key, {
          revision,
          signature,
          files: new Map(currentFiles.map((file) => [file.file_id, file])),
          setupFiles,
          loadedSetupIds,
        });
      });
    },
  });

  function getContext(
    agentId: string,
    executionContext?: SubagentExecutionContext,
  ): TContext | undefined {
    if (!session.isActive()) return contexts.get(agentId);
    return executionContexts.get(
      JSON.stringify(session.actorFor(agentId, executionContext, 'tools')),
    );
  }

  async function provision(
    toolNames: string[],
    agentId: string,
    signal: AbortSignal,
    executionContext?: SubagentExecutionContext,
  ) {
    if (!session.isActive()) return undefined;
    await session.prepareTools(agentId, executionContext, signal);
    return provisionPrepared(toolNames, agentId, signal, executionContext);
  }

  async function provisionPrepared(
    toolNames: string[],
    agentId: string,
    signal: AbortSignal,
    executionContext?: SubagentExecutionContext,
  ): Promise<CodeEnvFile[] | undefined> {
    if (!session.isActive()) return undefined;
    const key = JSON.stringify(session.actorFor(agentId, executionContext));
    if (!prepared.has(key)) throw new Error('The shared-file execution has not been prepared.');
    return serialize(key, signal, async () =>
      provisioningCallbacks.get(key)?.(toolNames, agentId, signal),
    );
  }

  const deliverToolEnd = async (
    callback: ToolEndCallback,
    data: Parameters<ToolEndCallback>[0],
    metadata: ToolEndCallbackMetadata,
  ): Promise<void> => {
    const executionContext = metadata.executionContext as SubagentExecutionContext | undefined;
    if (!session.isActive() || executionContext == null) return callback(data, metadata);
    const mcpFiles = getMCPFileArtifacts(data.output.artifact);
    if (mcpFiles.length > 0) {
      const producerId = metadata.executingAgentId ?? metadata.agentId ?? metadata.agent_id;
      if (typeof producerId === 'string' && producerId.length > 0) {
        session.recordFiles?.(producerId, executionContext, mcpFiles);
      }
    }
    if (!isCodeArtifactToolOutput(data.output) && !isCodeFileToolName(data.output.name)) {
      return callback(data, metadata);
    }
    const agentId = metadata.executingAgentId ?? metadata.agentId ?? metadata.agent_id;
    if (typeof agentId !== 'string')
      throw new Error('The shared-file producer has no agent identity.');
    const context = getContext(agentId, executionContext);
    if (!context) throw new Error('The shared-file producer has no execution context.');
    if (data.output.artifact == null || typeof data.output.artifact !== 'object') return;
    await session.capture(
      agentId,
      executionContext,
      data.output.tool_call_id,
      data.output.artifact as Parameters<typeof session.capture>[3],
      context.codeExecutionContext,
    );
  };

  return { session, getContext, provision, provisionPrepared, deliverToolEnd };
}
