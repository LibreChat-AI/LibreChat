import { Constants } from '@librechat/agents';
import { logger } from '@librechat/data-schemas';
import {
  Tools,
  ErrorTypes,
  EToolResources,
  mergeCodeEnvRef,
  resolveSandboxFilename,
} from 'librechat-data-provider';
import type { CodeEnvFile, SubagentExecutionContext } from '@librechat/agents';
import type { TFile } from 'librechat-data-provider';
import type { CodeEnvRefUpdate, ProvisionService, ProvisionedCodeFile } from './service';
import type { ProvisionToolContext } from '../code/queued';
import type { FileProvisionStorage } from '../operations';
import type { OversizedFile } from '../code/oversized';
import type { CodeApiUploadRegistry } from '~/utils';
import type { UploadBatchMember } from './batch';
import type { ServerRequest } from '~/types';
import {
  createCodeApiRateLimitBudget,
  getCodeApiTooLargeCacheOptions,
  isCodeApiFileTooLarge,
  isCodeApiPayloadTooLargeError,
  isCodeApiRateLimitError,
  markCodeApiFileTooLarge,
} from '~/utils';
import { formatOversizedCodeFilesNote, toCodeEnvFile } from '../code/priming';
import { planCodeUploadBatches } from '../code/batch';
import { withFileProvisioning } from '../operations';
import { planCodeFileUploads } from '../code/queued';
import { isCodeFileToolName } from '~/agents/tools';
import { getProjectFileOwner } from '../rag/owner';
import { canConsumeCodeFile } from '../consumers';
import { RagEmbeddingError } from '../rag/errors';
import { createUploadBatch } from './batch';

/** Deferred database write produced by a successful provisioning call. */
interface FileUpdate {
  file_id: string;
  metadata?: Record<string, unknown>;
  embedded?: boolean;
}

export type { ProvisionToolContext } from '../code/queued';

export interface ProvisionCallbackDeps {
  req: ServerRequest;
  fileStorage: FileProvisionStorage;
  /** Shared Code API upload registry (or lazy getter), including the bounded HTTP 413 rejection cache. */
  uploadRegistry?: CodeApiUploadRegistry | (() => CodeApiUploadRegistry | undefined);
  agentToolContexts: Map<string, ProvisionToolContext>;
  resolvePrimaryAgentId?: () => string | undefined;
  /** A child routed per call keeps its own context, keyed by its execution. */
  resolveExecutionContext?: (
    agentId: string | undefined,
    executionContext: SubagentExecutionContext | undefined,
  ) => ProvisionToolContext | undefined;
  provisionToCodeEnv: ProvisionService['provisionToCodeEnv'];
  /** Uploads the files of one tool-load batch with as few Code API requests as their sizes
   *  allow. Without it every file is its own request. */
  provisionBatchToCodeEnv?: ProvisionService['provisionBatchToCodeEnv'];
  provisionToVectorDB: ProvisionService['provisionToVectorDB'];
  updateFile: (update: FileUpdate) => Promise<unknown>;
  updateCodeEnvRef: (update: CodeEnvRefUpdate) => Promise<unknown>;
  /** Records one vector namespace without disturbing the others already recorded. */
  addEmbeddedEntity: (update: { file_id: string; entityId: string }) => Promise<unknown>;
}

/**
 * Selects the tool context for a provisioning batch and reports which agent id it
 * belongs to. The batch id is preferred, then the primary agent, then the sole context
 * when only one exists, mirroring how the tool loaders resolve theirs.
 *
 */
function resolveProvisionContext({
  agentId,
  agentToolContexts,
  primaryAgentId,
}: {
  agentId?: string;
  agentToolContexts: Map<string, ProvisionToolContext>;
  primaryAgentId?: string;
}): { ctx?: ProvisionToolContext; resolvedAgentId?: string } {
  if (agentId != null && agentToolContexts.has(agentId)) {
    return { ctx: agentToolContexts.get(agentId), resolvedAgentId: agentId };
  }
  if (primaryAgentId != null && agentToolContexts.has(primaryAgentId)) {
    return { ctx: agentToolContexts.get(primaryAgentId), resolvedAgentId: primaryAgentId };
  }
  if (agentToolContexts.size === 1) {
    const sole = agentToolContexts.entries().next().value;
    if (sole) {
      const [key, ctx] = sole;
      return { ctx, resolvedAgentId: key };
    }
  }
  return {};
}

export interface GeneratedFileQueueDeps
  extends Pick<
    ProvisionCallbackDeps,
    'agentToolContexts' | 'resolvePrimaryAgentId' | 'resolveExecutionContext'
  > {
  /** The context of a shared-file execution, read after a routed child's own: such a child
   *  provisions in a context of its own, so the files it generates belong there. */
  resolveSharedContext?: ProvisionCallbackDeps['resolveExecutionContext'];
}

/** The tool-end metadata naming the agent and the execution a file came from. */
interface GeneratedFileOwner {
  executingAgentId?: unknown;
  agentId?: unknown;
  agent_id?: unknown;
  executionContext?: SubagentExecutionContext;
}

/**
 * Builds the hook a tool-end handler calls with the save of a file a tool produced during the
 * run, such as a generated image. The file joins the queue of the context the producing agent's
 * code calls provision from, so its next code call uploads it like any queued input. The save
 * may still be running when it is handed over; the code call waits for it.
 */
export function createGeneratedFileQueue({
  agentToolContexts,
  resolvePrimaryAgentId,
  resolveExecutionContext,
  resolveSharedContext,
}: GeneratedFileQueueDeps): (
  file: Promise<TFile | null | undefined>,
  metadata?: GeneratedFileOwner,
) => void {
  return (file, metadata) => {
    const owner = metadata?.executingAgentId ?? metadata?.agentId ?? metadata?.agent_id;
    const agentId = typeof owner === 'string' && owner.length > 0 ? owner : undefined;
    const executionContext = metadata?.executionContext;
    const ctx =
      resolveExecutionContext?.(agentId, executionContext) ??
      resolveSharedContext?.(agentId, executionContext) ??
      resolveProvisionContext({
        agentId,
        agentToolContexts,
        primaryAgentId: resolvePrimaryAgentId?.(),
      }).ctx;
    if (ctx == null) {
      return;
    }
    ctx.generatedFiles = [...(ctx.generatedFiles ?? []), file];
  };
}

/** Resolves with `pending`, or rejects as soon as the tool call is cancelled. */
function untilAborted<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal == null) {
    return pending;
  }
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', abort);
        reject(error);
      },
    );
  });
}

/**
 * Moves the files a tool generated earlier in this run onto the agent's code queue, once their
 * saves settle. A generated image names no destination, so like an upload that made no choice
 * it goes to whichever tool can read it. Returns why each save failed; such a file never
 * reached storage, so unlike a failed upload there is nothing left to retry.
 */
async function queueGeneratedFiles(
  ctx: ProvisionToolContext,
  signal?: AbortSignal,
): Promise<unknown[]> {
  const pending = ctx.generatedFiles;
  if (!pending?.length) {
    return [];
  }
  /* The saves stay listed until they settle, so a concurrent code call for this agent waits
   * for them too instead of running without the image. */
  const saved = await untilAborted(Promise.allSettled(pending), signal);
  const remaining = ctx.generatedFiles?.filter((file) => !pending.includes(file)) ?? [];
  ctx.generatedFiles = remaining.length > 0 ? remaining : undefined;
  const unsaved: unknown[] = [];
  for (const result of saved) {
    if (result.status === 'rejected') {
      unsaved.push(result.reason);
      continue;
    }
    const file = result.value;
    if (!file?.file_id) {
      unsaved.push(new Error('The generated file has no stored record'));
      continue;
    }
    if (!canConsumeCodeFile(file)) {
      continue;
    }
    ctx.provisionState ??= {
      codeEnvFiles: [],
      vectorDBFiles: [],
      aliveFileIds: new Set(),
      agentScopedFileIds: new Set(),
    };
    if (!ctx.provisionState.codeEnvFiles.some((queued) => queued.file_id === file.file_id)) {
      ctx.provisionState.codeEnvFiles.push(file);
    }
  }
  return unsaved;
}

function getRetryAfterMs(reason: unknown): number {
  return reason != null &&
    typeof reason === 'object' &&
    'retryAfterMs' in reason &&
    typeof reason.retryAfterMs === 'number'
    ? reason.retryAfterMs
    : 0;
}

const FILE_NOTICES = Symbol('fileNotices');

/** What a tool that ran must say about files it ran without. */
interface FileNotices {
  code?: string;
  search?: string;
  /** Every file that the sandbox does not take, also when that was already said. */
  oversized?: OversizedFile[];
}

function attachFileNotices(files: CodeEnvFile[], notices: FileNotices): void {
  Object.defineProperty(files, FILE_NOTICES, {
    value: notices,
    enumerable: false,
    configurable: true,
  });
}

const readFileNotices = (files: unknown): FileNotices | undefined =>
  Array.isArray(files) ? (files as { [FILE_NOTICES]?: FileNotices })[FILE_NOTICES] : undefined;

/**
 * Reads the model-facing notice a `provisionFiles` result carries for `toolName`: files the Code
 * API rejected with HTTP 413, or files the RAG API turned down.
 */
export function getProvisionedFileNotice(files: unknown, toolName: string): string | undefined {
  const notices = readFileNotices(files);
  const notes = [
    isCodeFileToolName(toolName) ? notices?.code : undefined,
    readsVectorFiles(toolName) ? notices?.search : undefined,
  ].filter(Boolean);
  return notes.length > 0 ? notes.join('\n\n') : undefined;
}

/** The files of this agent that are not in the sandbox because of their size. */
export const getOversizedFiles = (files: unknown): OversizedFile[] =>
  readFileNotices(files)?.oversized ?? [];

/** Programmatic tool calling orchestrates nested tools whose names never reach the
 *  provisioning callback, so a file_search reachable only through it would otherwise run
 *  before its attachments were embedded. */
function readsVectorFiles(toolName: string): boolean {
  return (
    toolName === Tools.file_search ||
    toolName === Constants.PROGRAMMATIC_TOOL_CALLING ||
    toolName === Constants.BASH_PROGRAMMATIC_TOOL_CALLING
  );
}

interface FileFailure {
  file: TFile;
  reason: unknown;
}

interface FileFailures {
  code: FileFailure[];
  search: FileFailure[];
  /** Why each generated file that never reached storage could not be saved. */
  unsaved: unknown[];
}

function quoteNames(failures: FileFailure[]): string {
  return failures.map(({ file }) => `"${file.filename || file.file_id || 'file'}"`).join(', ');
}

function formatRefusedSearchNote(refused: FileFailure[], agentIds: ReadonlySet<string>): string {
  // A searched file may have the same name. The primer only loads its record later.
  const names = refused.map(({ file: { filename, file_id } }) => {
    const label = agentIds.has(file_id) ? 'agent file ID' : 'file ID';
    return filename ? `"${filename}" (${label}: ${file_id})` : `"${file_id}"`;
  });
  // RetrievalCall reads everything up to the next section as part of the last passage.
  return `---\nNote: These files could not be prepared for file search and were not searched: ${names.join(', ')}. Only the other files were eligible for file search.`;
}

/** The longest wait the Code API asked for, since a sooner retry would be turned away again. */
function getLongestWaitMs(reasons: unknown[]): number {
  return Math.max(0, ...reasons.map(getRetryAfterMs));
}

function formatCodeNote({ code, unsaved }: FileFailures): string {
  const limited = code.filter(({ reason }) => isCodeApiRateLimitError(reason));
  const refused = code.filter(({ reason }) => !isCodeApiRateLimitError(reason));
  const notes: string[] = [];
  if (refused.length > 0) {
    notes.push(
      `These files could not be handed to the code environment and are not available there: ${quoteNames(refused)}.`,
    );
  }
  if (limited.length > 0) {
    const waitMs = getLongestWaitMs(limited.map(({ reason }) => reason));
    const retry = waitMs > 0 ? `in ${Math.ceil(waitMs / 1000)} seconds` : 'later';
    notes.push(
      `The code environment has reached its rate limit for uploads, so these files are not available there yet: ${quoteNames(limited)}. Try again ${retry}.`,
    );
  }
  if (unsaved.length > 0) {
    notes.push(
      `${unsaved.length} generated file(s) could not be saved and are not available in the code environment. Calling the tool again runs it without them.`,
    );
  }
  return notes.length > 0 ? `This tool was not run. ${notes.join(' ')}` : '';
}

function formatSearchNote({ search }: FileFailures): string {
  return search.length > 0
    ? `This tool was not run. These files could not be prepared for file search and cannot be searched: ${quoteNames(search)}.`
    : '';
}

function describeFailures({ code, search, unsaved }: FileFailures): string {
  if (code.length > 0) {
    const limited = code.map(({ reason }) => reason).filter(isCodeApiRateLimitError);
    const waitMs = getLongestWaitMs(limited);
    const retryHint = waitMs > 0 ? ` (retry in ${Math.ceil(waitMs / 1000)}s)` : '';
    const rateLimitNote =
      limited.length > 0
        ? `. The Code API rate limit turned away ${limited.length} of them${retryHint}`
        : '';
    return `Failed to provision ${code.length} file(s) to the code environment; aborting tool execution rather than running without them${rateLimitNote}`;
  }
  if (unsaved.length > 0) {
    return `Failed to save ${unsaved.length} generated file(s), so they are not in the code environment; aborting tool execution rather than running without them`;
  }
  return `Failed to provision ${search.length} file(s) for search; aborting tool execution rather than searching without them`;
}

/**
 * Files a tool batch needs did not reach the place its tools read them from. The tools that
 * depend on them must not run; {@link noteFor} is what the model is told instead. Tools that
 * depend on none of the missing files can still run, with the refs in `files`.
 */
export class FilesUnavailableError extends Error {
  readonly name = 'FilesUnavailableError';
  readonly code: string | undefined;
  readonly status: number | undefined;
  /** What went wrong underneath, for the log only: it can hold storage paths and service text. */
  readonly errors: unknown[];
  /** Code-environment refs that did arrive and that the unaffected calls of this batch need. */
  readonly files: CodeEnvFile[];
  private readonly codeNote: string;
  private readonly searchNote: string;

  constructor(failures: FileFailures, files: CodeEnvFile[]) {
    const errors = [
      ...failures.code.map(({ reason }) => reason),
      ...failures.unsaved,
      ...failures.search.map(({ reason }) => reason),
    ];
    super(describeFailures(failures), { cause: errors[0] });
    this.errors = errors;
    this.files = files;
    this.codeNote = formatCodeNote(failures);
    this.searchNote = formatSearchNote(failures);
    if (failures.code.length === 0) {
      return;
    }
    const limited = errors.every(isCodeApiRateLimitError);
    this.code = limited ? 'CODE_API_RATE_LIMITED' : ErrorTypes.CODE_FILES_REFUSED;
    this.status = limited ? 429 : undefined;
  }

  /** Why this tool cannot run, in words for the model, or `undefined` when it can. */
  noteFor(toolName: string): string | undefined {
    const note =
      (isCodeFileToolName(toolName) && this.codeNote) ||
      (readsVectorFiles(toolName) && this.searchNote);
    return note || undefined;
  }
}

/**
 * Builds the ON_TOOL_EXECUTE provisioning callback. Shared by the chat path and the
 * OpenAI-compatible controllers so every surface provisions queued attachments before
 * the tool that needs them loads.
 */
export function createProvisionFilesCallback({
  req,
  fileStorage,
  uploadRegistry,
  agentToolContexts,
  resolvePrimaryAgentId,
  resolveExecutionContext,
  provisionToCodeEnv,
  provisionBatchToCodeEnv,
  provisionToVectorDB,
}: ProvisionCallbackDeps): (
  toolNames: string[],
  agentId?: string,
  signal?: AbortSignal,
  executionContext?: SubagentExecutionContext,
) => Promise<CodeEnvFile[]> {
  /* Agents in a handoff or parallel graph are initialized independently over the same
   * request attachments, so each holds its own ProvisionState for the same file. Keyed
   * per file, destination and scope, this makes the upload happen once for the request;
   * every agent still applies the result to its own tool resources below. The shared
   * work includes the database write, because the tools loaded right after this callback
   * re-read the stored record and skip files whose reference is not there yet. */
  const inFlight = new Map<string, Promise<unknown>>();

  function shareProvisioning<T>(key: string | undefined, start: () => Promise<T>): Promise<T> {
    if (key == null) {
      return start();
    }
    const existing = inFlight.get(key) as Promise<T> | undefined;
    if (existing) {
      return existing;
    }
    const promise = start();
    inFlight.set(key, promise);
    /* Forget failures so a later tool call in the same request retries the upload
     * instead of replaying the rejection. */
    promise.catch(() => {
      if (inFlight.get(key) === promise) {
        inFlight.delete(key);
      }
    });
    return promise;
  }

  return async function provisionFiles(
    toolNames: string[],
    agentId?: string,
    signal?: AbortSignal,
    executionContext?: SubagentExecutionContext,
  ): Promise<CodeEnvFile[]> {
    signal?.throwIfAborted();
    /* agentId is optional on this callback and a batch for the primary agent may omit
     * it, so fall back the way the tool loaders do. Otherwise the queue is missed and
     * the tool runs without its attachments. */
    /* Resolve the context and the id together. Scoping agent files by the raw argument
     * while reading state from a fallback context would upload them as user-scoped,
     * then reconstruct them as agent-scoped on the next turn, and the entity id used to
     * query those vectors would no longer match the one they were stored under. */
    const placedCtx = resolveExecutionContext?.(agentId, executionContext);
    const { ctx, resolvedAgentId } =
      placedCtx != null
        ? { ctx: placedCtx, resolvedAgentId: agentId }
        : resolveProvisionContext({
            agentId,
            agentToolContexts,
            primaryAgentId: resolvePrimaryAgentId?.(),
          });
    /** The same set that decides whether an agent wants code-file provisioning at all,
     *  so a tool cannot be eligible in one place and unrecognized in the other. */
    const needsCode = toolNames.some(isCodeFileToolName);
    const needsSearch = toolNames.some(readsVectorFiles);
    /* A generated image the code may need never reached storage; this call says so rather
     * than run without it, and later calls run as usual. */
    const unsaved = ctx != null && needsCode ? await queueGeneratedFiles(ctx, signal) : [];
    for (const reason of new Set(unsaved)) {
      logger.error('[provisionFiles] A generated file was not saved', reason);
    }
    const uploadsCode = needsCode && unsaved.length === 0;
    if (!ctx?.provisionState || (!uploadsCode && !needsSearch)) {
      if (unsaved.length > 0) {
        throw new FilesUnavailableError({ code: [], search: [], unsaved }, []);
      }
      return [];
    }

    const { provisionState } = ctx;

    const userId = req.user?.id;
    if (!userId) throw new Error('File provisioning requires an authenticated user');

    /** Chat attachments and generated code outputs stay in the user's sandbox and unscoped
     *  vector index; only this agent's own setup files are scoped to it. Membership decides
     *  that, not the record's context: a user may attach another agent's setup file to this
     *  conversation, and provisioning it under this agent would place it in a namespace
     *  this agent's other users can read. */
    const entityIdForFile = (file: TFile) =>
      file.file_id && provisionState.agentScopedFileIds.has(file.file_id)
        ? resolvedAgentId
        : undefined;

    /** A project file added by somebody else is embedded for that person, so that it is found by
     *  them and by every member, and not just by whoever happened to search first. */
    const vectorEntityForFile = (file: TFile) => {
      const owner = getProjectFileOwner(file);
      return entityIdForFile(file) ?? (owner !== userId ? owner : undefined);
    };

    /** Which vector namespace holds the file after this upload. Unscoped uploads are
     *  partitioned by the requesting user, so recording only agent namespaces would leave
     *  a foreign setup file looking unembedded here forever, re-embedding every turn. */
    const namespaceForFile = (file: TFile) => vectorEntityForFile(file) ?? userId;

    /** Two agents may resolve different code deployments, where the same file genuinely
     *  needs uploading to each, so the destination is part of the sharing key. */
    const codeRouteKey =
      ctx.codeExecutionContext?.executionRouteKey ??
      ctx.codeExecutionContext?.executionProfile ??
      'default';
    const shareKey = (resource: string, file: TFile, destination = '') =>
      file.file_id
        ? `${resource}:${file.file_id}:${entityIdForFile(file) ?? ''}:${destination}`
        : undefined;

    /** Surface a just-provisioned file to the tool loaded immediately after: the code
     *  and file_search primers read `tool_resources.<resource>.files`. */
    if (!ctx.tool_resources) {
      ctx.tool_resources = {};
    }
    const addProvisionedFile = (
      file: TFile,
      resourceType: EToolResources,
      agentScoped?: boolean,
    ) => {
      if (!file.file_id) {
        return;
      }
      const toolResources = ctx.tool_resources as Record<
        string,
        { files?: TFile[]; file_ids?: string[] } | undefined
      >;
      const resource = toolResources[resourceType] ?? {};
      /** Agent-scoped file_search files are embedded under `entity_id: agentId`, so
       *  they must be queried by `file_ids` (primeFiles marks those `fromAgent` and
       *  passes `entity_id`); user chat attachments and code files live in `files`. */
      if (agentScoped && resourceType === EToolResources.file_search) {
        const fileIds = resource.file_ids ? [...resource.file_ids] : [];
        if (!fileIds.includes(file.file_id)) {
          fileIds.push(file.file_id);
        }
        toolResources[resourceType] = { ...resource, file_ids: fileIds };
        return;
      }
      const files = resource.files ? [...resource.files] : [];
      if (!files.some((existing) => existing.file_id === file.file_id)) {
        files.push(file);
      }
      toolResources[resourceType] = { ...resource, files };
    };

    /** Files whose provisioning rejected this turn; kept queued so a transient
     *  outage can retry next turn instead of being silently dropped. */
    const failedCodeFiles: FileFailure[] = [];
    const failedVectorFiles: FileFailure[] = [];
    const oversizedCodeFiles: TFile[] = needsCode ? [...(ctx.pendingOversizedCodeFiles ?? [])] : [];
    const recordOversized = (file: TFile): void => {
      if (!oversizedCodeFiles.some((existing) => existing.file_id === file.file_id)) {
        oversizedCodeFiles.push(file);
      }
      provisionState.tooLargeCodeFiles ??= [];
      if (!provisionState.tooLargeCodeFiles.some((existing) => existing.file_id === file.file_id)) {
        provisionState.tooLargeCodeFiles.push(file);
      }
    };
    /* The graph seeded each tool call's code-session context from the sessions that
     * existed at run start, which predate this upload. Returning the refs lets the
     * caller fold them into the current batch, since the sandbox receives files only
     * through that context. */
    const provisionedCodeFiles: CodeEnvFile[] = needsCode
      ? [...(ctx.pendingProvisionedCodeFiles ?? [])]
      : [];
    if (uploadsCode && provisionState.codeEnvFiles.length > 0) {
      const plannedUploads = planCodeFileUploads({
        context: ctx,
        contexts: agentToolContexts.values(),
        agentId: resolvedAgentId,
        userId: req.user?.id,
        useAdvertisedNames: true,
      });
      provisionState.codeEnvDestinations ??= new Map();
      for (const { file, destination } of plannedUploads) {
        provisionState.codeEnvDestinations.set(file.file_id, destination);
      }
      const resolvedUploadRegistry =
        typeof uploadRegistry === 'function' ? uploadRegistry() : uploadRegistry;
      const tooLargeCacheOptions = getCodeApiTooLargeCacheOptions(req);
      const uploads: typeof plannedUploads = [];
      for (const upload of plannedUploads) {
        if (
          isCodeApiFileTooLarge(
            resolvedUploadRegistry,
            codeRouteKey,
            upload.file,
            tooLargeCacheOptions,
          )
        ) {
          recordOversized(upload.file);
          continue;
        }
        uploads.push(upload);
      }
      const queuedCodeFiles = uploads.map(({ file }) => file);
      /** Every file in this tool-load batch shares one wait allowance. */
      const codeApiRateLimitBudget = createCodeApiRateLimitBudget(
        req.config?.endpoints?.agents?.codeApiMaxRetryWaitMs,
      );
      /** Files sharing a request, keyed by file. One request carries one resource identity. */
      const batchMembers = new Map<string, UploadBatchMember<ProvisionedCodeFile>>();
      if (provisionBatchToCodeEnv && uploads.length > 0) {
        const byScope = new Map<string | undefined, typeof uploads>();
        for (const upload of uploads) {
          const scope = entityIdForFile(upload.file);
          const scoped = byScope.get(scope);
          if (scoped) scoped.push(upload);
          else byScope.set(scope, [upload]);
        }
        for (const [entity_id, scoped] of byScope) {
          for (const batch of planCodeUploadBatches(scoped, ({ file }) => file.bytes).batches) {
            const members = createUploadBatch(batch, (joined) =>
              provisionBatchToCodeEnv({
                req,
                entity_id,
                route: ctx.codeExecutionContext,
                signal,
                rateLimitBudget: codeApiRateLimitBudget,
                files: joined.map(({ entry, onUploadStart }) => ({
                  file: entry.file,
                  sandboxFilename: entry.destination,
                  onUploadStart,
                })),
              }),
            );
            for (let i = 0; i < batch.length; i++) {
              batchMembers.set(batch[i].file.file_id, members[i]);
            }
          }
        }
      }
      const results = await Promise.allSettled(
        uploads.map(async ({ file, destination: sandboxFilename }) => {
          const batchMember = batchMembers.get(file.file_id);
          const provisioned = await shareProvisioning(
            shareKey(`code:${codeRouteKey}`, file, sandboxFilename),
            () =>
              withFileProvisioning({
                file,
                userId,
                storage: fileStorage,
                destination: JSON.stringify([
                  'code',
                  codeRouteKey,
                  entityIdForFile(file) ? 'agent' : 'user',
                  entityIdForFile(file) ?? userId,
                  null,
                  sandboxFilename,
                ]),
                uniqueRemote: true,
                operation: async (_claim, onUploadStart) => {
                  const { refUpdate, sandboxFilename: storedSandboxFilename } = batchMember
                    ? await batchMember.upload(onUploadStart)
                    : await provisionToCodeEnv({
                        req,
                        file,
                        entity_id: entityIdForFile(file),
                        route: ctx.codeExecutionContext,
                        sandboxFilename,
                        signal,
                        rateLimitBudget: codeApiRateLimitBudget,
                        onUploadStart,
                      });
                  const ref = { ...refUpdate.ref, sandboxFilename: storedSandboxFilename };
                  return {
                    value: ref,
                    commit: { code: { ...refUpdate, ref } },
                  };
                },
              }),
          ).finally(() => batchMember?.release());
          file.metadata = { ...file.metadata, ...mergeCodeEnvRef(file.metadata, provisioned) };
          addProvisionedFile(file, EToolResources.execute_code);
          const ref = provisioned;
          if (ref?.storage_session_id && ref.file_id) {
            /* The name the sandbox stored it under: a converted image is renamed on
             * upload, and telling the model the record's name sends it to a path that
             * does not exist. */
            const codeFile = toCodeEnvFile(ref, ref.sandboxFilename ?? file.filename);
            const existingIndex = provisionedCodeFiles.findIndex(
              (existing) => existing.id === codeFile.id && existing.name === codeFile.name,
            );
            if (existingIndex >= 0) {
              provisionedCodeFiles[existingIndex] = codeFile;
            } else {
              provisionedCodeFiles.push(codeFile);
            }
          }
        }),
      );
      /* allSettled keeps independent file failures retryable, but cancellation belongs
       * to the whole tool run. Preserve it before translating rejections into queued
       * files or starting search provisioning. */
      signal?.throwIfAborted();
      /* Files sharing one refused request fail for one reason; it is logged once. */
      const loggedReasons = new Set<unknown>();
      const succeededCodeFileIds = new Set<string>();
      results.forEach((result, index) => {
        const file = queuedCodeFiles[index];
        if (result.status === 'fulfilled') {
          succeededCodeFileIds.add(file.file_id);
          return;
        }
        if (isCodeApiPayloadTooLargeError(result.reason)) {
          logger.warn(
            `[provisionFiles] Skipping "${file.filename}" (${file.file_id}): rejected by Code API as too large (HTTP 413)`,
          );
          markCodeApiFileTooLarge(resolvedUploadRegistry, codeRouteKey, file, tooLargeCacheOptions);
          recordOversized(file);
          return;
        }
        if (!loggedReasons.has(result.reason)) {
          loggedReasons.add(result.reason);
          logger.error('[provisionFiles] Code env provisioning failed', result.reason);
        }
        failedCodeFiles.push({ file, reason: result.reason });
      });
      provisionState.codeEnvFiles = failedCodeFiles.map(({ file }) => file);
      if (succeededCodeFileIds.size > 0) {
        for (let i = oversizedCodeFiles.length - 1; i >= 0; i--) {
          if (succeededCodeFileIds.has(oversizedCodeFiles[i].file_id)) {
            oversizedCodeFiles.splice(i, 1);
          }
        }
        if (provisionState.tooLargeCodeFiles?.length) {
          const remainingTooLarge = provisionState.tooLargeCodeFiles.filter(
            (file) => !succeededCodeFileIds.has(file.file_id),
          );
          provisionState.tooLargeCodeFiles =
            remainingTooLarge.length > 0 ? remainingTooLarge : undefined;
        }
      }
      if (provisionedCodeFiles.length > 0) {
        ctx.pendingProvisionedCodeFiles = provisionedCodeFiles;
      }
      ctx.pendingOversizedCodeFiles =
        oversizedCodeFiles.length > 0 ? oversizedCodeFiles : undefined;
    }

    // A concurrent search may have finished while this batch uploaded its code files.
    let refusedVectorFiles = needsSearch ? (provisionState.refusedVectorFiles ?? []) : [];
    if (needsSearch && provisionState.vectorDBFiles.length > 0) {
      const queuedVectorFiles = provisionState.vectorDBFiles;
      const results = await Promise.allSettled(
        queuedVectorFiles.map(async (file) => {
          const result = await shareProvisioning(
            shareKey('search', file, namespaceForFile(file)),
            () =>
              withFileProvisioning({
                file,
                userId,
                storage: fileStorage,
                destination: JSON.stringify(['search', namespaceForFile(file)]),
                search: { namespace: namespaceForFile(file) },
                operation: async (_claim, onUploadStart) => {
                  const provisioned = await provisionToVectorDB({
                    req,
                    file,
                    entity_id: vectorEntityForFile(file),
                    signal,
                    onUploadStart,
                  });
                  if (!provisioned.embedded || !provisioned.fileUpdate) {
                    throw new Error('Vector store did not confirm file provisioning');
                  }
                  return {
                    value: provisioned,
                    commit: { embedded: true, entityId: namespaceForFile(file) },
                  };
                },
              }),
          );
          if (result.embedded) {
            file.embedded = true;
            const namespace = namespaceForFile(file);
            if (namespace != null) {
              const recorded = new Set(file.metadata?.embeddedEntities ?? []);
              recorded.add(namespace);
              file.metadata = { ...file.metadata, embeddedEntities: [...recorded] };
            }
            addProvisionedFile(
              file,
              EToolResources.file_search,
              entityIdForFile(file) !== undefined,
            );
            return;
          }
          /* Resolving with embedded false is a normal outcome of the service, returned
           * when the vector store declines the file, and it means the same thing as a
           * throw: the vectors are not there. Treated as a failure so the file stays
           * queued and search does not proceed without it. */
          throw new Error(`Vector store did not embed "${file.filename}" (${file.file_id})`);
        }),
      );
      signal?.throwIfAborted();
      const attempted = new Set(queuedVectorFiles.map((file) => file.file_id));
      refusedVectorFiles = refusedVectorFiles.filter(({ file }) => !attempted.has(file.file_id));
      results.forEach((result, index) => {
        if (result.status === 'rejected') {
          logger.error('[provisionFiles] Vector DB provisioning failed', result.reason);
          const { reason } = result;
          const refused = reason instanceof RagEmbeddingError && reason.fileRefused;
          (refused ? refusedVectorFiles : failedVectorFiles).push({
            file: queuedVectorFiles[index],
            reason,
          });
        }
      });
      provisionState.refusedVectorFiles =
        refusedVectorFiles.length > 0 ? refusedVectorFiles : undefined;
      /* Preserved for a later retry. The search does not run without them: one that silently
       * omits the file the user asked about is a wrong answer, not a smaller one. */
      provisionState.vectorDBFiles = failedVectorFiles.map(({ file }) => file);
    }

    /* The sandbox or vector store does not have an attachment, so the tools that read from
     * there must not run. The refs and the note below go only to a call that will. */
    const search = ctx.tool_resources[EToolResources.file_search];
    if (search && refusedVectorFiles.length > 0) {
      /* The primer reloads agent files by ID and appends chat files. Exclude both copies
       * from this turn, even if an older embedding would still answer the query. */
      const refused = new Set(refusedVectorFiles.map(({ file }) => file.file_id));
      if (search.file_ids) {
        search.file_ids = search.file_ids.filter((id) => !refused.has(id));
      }
      if (search.files) {
        search.files = search.files.filter((file) => !refused.has(file.file_id));
      }
    }
    const hasOthers = search?.files?.length || search?.file_ids?.length;
    const searchFailures =
      failedVectorFiles.length > 0 || !hasOthers
        ? [...failedVectorFiles, ...refusedVectorFiles]
        : [];
    const failures = { code: failedCodeFiles, search: searchFailures, unsaved };
    const codeFailed = failedCodeFiles.length > 0 || unsaved.length > 0;
    const runnable = codeFailed
      ? []
      : toolNames.filter(
          (name) =>
            isCodeFileToolName(name) && (searchFailures.length === 0 || !readsVectorFiles(name)),
        );

    /* A read_file batch may be a skill reference the host answers without the sandbox, so it
     * keeps the handoff for the code call that follows instead of claiming it. */
    if (runnable.some((name) => name !== Constants.READ_FILE)) {
      ctx.pendingProvisionedCodeFiles = undefined;
    }
    const notices: FileNotices = {};
    if (runnable.length > 0 && oversizedCodeFiles.length > 0) {
      notices.code = formatOversizedCodeFilesNote(oversizedCodeFiles);
      ctx.pendingOversizedCodeFiles = undefined;
    }
    if (refusedVectorFiles.length > 0 && searchFailures.length === 0) {
      notices.search = formatRefusedSearchNote(
        refusedVectorFiles,
        provisionState.agentScopedFileIds,
      );
    }
    if (needsCode && provisionState.tooLargeCodeFiles?.length) {
      const { codeEnvDestinations, tooLargeCodeFiles } = provisionState;
      notices.oversized = tooLargeCodeFiles.map(({ file_id, filename, type, bytes }) => ({
        path: codeEnvDestinations?.get(file_id) ?? resolveSandboxFilename(filename, type),
        size: bytes,
      }));
    }
    const unavailable = codeFailed || searchFailures.length > 0;
    const files = unavailable && runnable.length === 0 ? [] : provisionedCodeFiles;
    if (notices.code || notices.search || notices.oversized) {
      attachFileNotices(files, notices);
    }
    if (unavailable) {
      throw new FilesUnavailableError(failures, files);
    }
    return files;
  };
}
