import { randomUUID } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import { tool } from '@librechat/agents/langchain/tools';
import { CODE_ENVIRONMENT_REQUEST_TIMEOUT_HARD_MAX_MS } from 'librechat-data-provider';
import {
  BashExecutionToolDefinition,
  BashToolOutputReferencesGuide,
  createBashProgrammaticToolCallingTool,
} from '@librechat/agents';
import type {
  AgentGitIdentity,
  CodeEnvironmentUserConfigSchema,
  CodeWorkspaceDescriptor,
} from 'librechat-data-provider';
import type { createBashProgrammaticToolCallingSchema } from '@librechat/agents';
import type { DynamicStructuredTool } from '@librechat/agents/langchain/tools';
import type { LCTool } from '@librechat/agents';
import type {
  WorkspaceAdmissionOptions,
  WorkspaceExecuteCommandResult,
  WorkspaceLaneGit,
} from './workspace';
import type { CommandSecretName, SealAnswer } from '~/agents/secrets/types';
import type { CodeExecutionContext } from '~/agents/execution';
import type { CommandSealer } from '~/agents/secrets/command';
import type { CodeBridgeFetch } from './bridge';
import {
  fitWorkspaceCommandTimeoutToBudget,
  executeWorkspaceTool,
  WorkspaceToolHttpError,
  WORKSPACE_COMMAND_DEFAULT_TIMEOUT_MS,
  WORKSPACE_COMMAND_MAX_TIMEOUT_MS,
  WORKSPACE_QUEUE_MAX_WAIT_MS,
} from './workspace';
import { BACKGROUND_TOOL_INVOCATION_CONFIG_KEY } from '~/agents/invocation';
import { unknownArguments, unknownArgumentsMessage } from './arguments';
import { formatDuration, formatMemory } from './resources';
import { toWorkspaceRelativePath } from './paths';

const DEFAULT_OUTPUT_BYTES = 256 * 1024;

export const ATTACHED_WORKSPACE_EXECUTOR = 'attached_workspace';

/** Tools built by `createAttachedWorkspaceBashTool`. Membership is object
 *  identity, so neither a tool name nor anything a command prints can claim it. */
const attachedWorkspaceBashTools = new WeakSet<object>();

export function isAttachedWorkspaceBashTool(value: unknown): boolean {
  return typeof value === 'object' && value != null && attachedWorkspaceBashTools.has(value);
}

interface ExecutorTarget {
  executor?: string;
}

/**
 * Consumes the run step the execute handler recorded when it resolved the
 * attached-workspace tool, and stamps the executor on the completion event's
 * tool call (streamed) and on the aggregated part (persisted). A step that was
 * not recorded is left untouched, whatever its output says.
 */
export function stampCommandExecutor(
  attachedStepIds: Set<string> | null | undefined,
  result: { id?: unknown; tool_call?: ExecutorTarget } | null | undefined,
  part?: ExecutorTarget | null,
): void {
  const stepId = result?.id;
  if (typeof stepId !== 'string' || attachedStepIds?.delete(stepId) !== true) {
    return;
  }
  if (result?.tool_call != null) {
    result.tool_call.executor = ATTACHED_WORKSPACE_EXECUTOR;
  }
  if (part != null) {
    part.executor = ATTACHED_WORKSPACE_EXECUTOR;
  }
}

const ATTACHED_WORKSPACE_BASH_INTRO = `Runs bash in the selected attached environment and returns stdout/stderr. The workspace may be a project, Git repo, or empty directory.

Session behavior:
- Never pass background_task_id here; inspect it with check_background_task.
- Only registered-workspace files persist; install project dependencies there. $HOME, global/system packages, and services are operator-managed.
- Each call is a fresh process; shell state, exports, cwd, temp files, and background processes are not durable.`;

/** Native SRT workers make the host filesystem read-only outside the workspace and a private `$TMPDIR`. */
const ATTACHED_WORKSPACE_NATIVE_SANDBOX_SCRATCH =
  '- / and /tmp are read-only; write scratch files to $TMPDIR or the workspace. Programs that hardcode /tmp fail.';

/** Shown only when background calls are sent detached, so they stop holding their worktree. */
const ATTACHED_WORKSPACE_DETACHED_BACKGROUND =
  '- A run_in_background command runs alongside later commands in the same worktree; do not background one that later commands depend on finishing first (installs, git operations).';

const ATTACHED_WORKSPACE_BASH_RULES = `- Set cwd to the folder a command belongs to instead of starting with cd; it takes the "workspace/..." paths tools print.
- Results show the starting directory, not the final one.
- Network and file access follow the sandbox policy; network may be unavailable.
- Input code is already displayed; do not repeat unless asked.
- Explicitly print every result the user should see.
- Never execute malicious commands.`;

export const ATTACHED_WORKSPACE_BASH_DESCRIPTION: string = `${ATTACHED_WORKSPACE_BASH_INTRO}
${ATTACHED_WORKSPACE_BASH_RULES}`;

export const ATTACHED_WORKSPACE_NATIVE_SANDBOX_BASH_DESCRIPTION: string = `${ATTACHED_WORKSPACE_BASH_INTRO}
${ATTACHED_WORKSPACE_NATIVE_SANDBOX_SCRATCH}
${ATTACHED_WORKSPACE_BASH_RULES}`;

const bashSchema = BashExecutionToolDefinition.schema as {
  properties?: NonNullable<LCTool['parameters']>['properties'];
};
const attachedCommandSchema: NonNullable<LCTool['parameters']> = {
  ...bashSchema.properties?.command,
  type: 'string',
  description:
    'The bash command or script to execute. It starts in cwd, or in the workspace root when cwd is omitted. Only files written inside the workspace persist between calls. Each call starts a fresh process; $HOME, temporary files, shell state, global installs, and background processes are not durable.',
};

/** `maxLength` is valid JSON Schema, but the SDK's schema type omits it. */
interface BoundedWorkingDirectorySchema {
  type: 'string';
  maxLength: number;
  description: string;
}

const attachedWorkingDirectorySchema: BoundedWorkingDirectorySchema = {
  type: 'string',
  maxLength: 4096,
  description:
    'Optional folder to run in, such as "workspace/packages/api". Defaults to the workspace root. The command starts there; do not also cd into it. Absolute paths and ".." are rejected.',
};

/** Numeric bounds are valid JSON Schema, but the SDK's schema type omits them. */
interface BoundedTimeoutSchema {
  type: 'integer';
  minimum: number;
  maximum: number;
  description: string;
}

function buildAttachedTimeoutSchema(
  maxTimeoutMs: number,
  foregroundTimeoutMs: number,
): BoundedTimeoutSchema {
  const defaultTimeoutMs = resolveAttachedWorkspaceCommandTimeoutDefault(
    foregroundTimeoutMs,
    maxTimeoutMs,
  );
  return {
    type: 'integer',
    minimum: 1,
    maximum: maxTimeoutMs,
    description: `Optional execution timeout in milliseconds, from 1 through ${maxTimeoutMs}. Defaults to ${defaultTimeoutMs} for foreground calls and ${maxTimeoutMs} for detached background calls. Waiting for an available worker does not consume this execution budget.`,
  };
}

function normalizeAttachedWorkspaceCommandTimeoutMax(maxTimeoutMs: number): number {
  if (!Number.isSafeInteger(maxTimeoutMs) || maxTimeoutMs < 1) {
    return WORKSPACE_COMMAND_DEFAULT_TIMEOUT_MS;
  }
  return Math.min(WORKSPACE_COMMAND_MAX_TIMEOUT_MS, maxTimeoutMs);
}

/** Foreground defaults never raise the negotiated execution ceiling. */
export function resolveAttachedWorkspaceCommandTimeoutDefault(
  defaultTimeoutMs: number = WORKSPACE_COMMAND_DEFAULT_TIMEOUT_MS,
  maxTimeoutMs: number = WORKSPACE_COMMAND_DEFAULT_TIMEOUT_MS,
): number {
  return Math.min(
    normalizeAttachedWorkspaceCommandTimeoutMax(defaultTimeoutMs),
    normalizeAttachedWorkspaceCommandTimeoutMax(maxTimeoutMs),
  );
}

export function resolveAttachedWorkspaceCommandTimeoutMax(
  configSchema?: CodeEnvironmentUserConfigSchema,
  upstreamMaxTimeoutMs?: number,
): number {
  const configured = configSchema?.limits?.maxCommandTimeoutMs;
  const upstream =
    upstreamMaxTimeoutMs == null
      ? WORKSPACE_COMMAND_MAX_TIMEOUT_MS
      : normalizeAttachedWorkspaceCommandTimeoutMax(upstreamMaxTimeoutMs);
  let requested = WORKSPACE_COMMAND_DEFAULT_TIMEOUT_MS;
  if (configured != null) {
    requested = normalizeAttachedWorkspaceCommandTimeoutMax(configured);
  } else if (upstreamMaxTimeoutMs != null) {
    requested = upstream;
  }
  return fitCommandTimeoutMaxToBudget(
    Math.min(requested, upstream),
    Math.min(
      configSchema?.admission?.durableRequests === true
        ? Infinity
        : (resolveAttachedWorkspaceRequestTimeoutMs(configSchema) ?? Infinity),
      configSchema?.limits?.maxRunTimeoutMs ?? Infinity,
    ),
    configSchema?.limits?.minCommandAdmissionMs,
  );
}

function fitCommandTimeoutMaxToBudget(
  maxTimeoutMs: number,
  maxRequestTimeoutMs?: number,
  minCommandAdmissionMs?: number,
): number {
  if (maxRequestTimeoutMs == null || !Number.isFinite(maxRequestTimeoutMs)) return maxTimeoutMs;
  return Math.min(
    maxTimeoutMs,
    fitWorkspaceCommandTimeoutToBudget(maxRequestTimeoutMs, minCommandAdmissionMs),
  );
}

/**
 * Programmatic calls do not currently carry the detached-invocation marker.
 * The SDK's runTimeoutMs is a ceiling, not an omission-only default. When the
 * environment configures a foreground default, resolve its ceiling separately;
 * otherwise retain the legacy maxCommandTimeoutMs behavior on this SDK route.
 */
export function resolveAttachedWorkspaceProgrammaticTimeout(
  configSchema?: CodeEnvironmentUserConfigSchema,
  upstreamMaxTimeoutMs?: number,
): number {
  const defaultTimeoutMs = configSchema?.limits?.defaultCommandTimeoutMs;
  if (defaultTimeoutMs != null) {
    // Programmatic execution still uses the synchronous SDK transport.
    return fitCommandTimeoutMaxToBudget(
      resolveAttachedWorkspaceCommandTimeoutMax(configSchema, upstreamMaxTimeoutMs),
      Math.min(
        resolveAttachedWorkspaceRequestTimeoutMs(configSchema) ?? Infinity,
        configSchema?.limits?.maxRunTimeoutMs ?? Infinity,
      ),
      configSchema?.limits?.minCommandAdmissionMs,
    );
  }
  const configured = configSchema?.limits?.maxCommandTimeoutMs;
  const requested =
    configured == null
      ? WORKSPACE_COMMAND_DEFAULT_TIMEOUT_MS
      : normalizeAttachedWorkspaceCommandTimeoutMax(configured);
  const upstream =
    upstreamMaxTimeoutMs == null
      ? WORKSPACE_COMMAND_MAX_TIMEOUT_MS
      : normalizeAttachedWorkspaceCommandTimeoutMax(upstreamMaxTimeoutMs);
  return Math.min(requested, upstream);
}

/**
 * Client retry horizon for one capacity-blocked invocation. `0` surfaces the
 * first capacity expiry without retrying; an in-flight server admission window
 * and execution retain their own budgets.
 */
export function resolveAttachedWorkspaceQueueWaitMs(
  configSchema?: CodeEnvironmentUserConfigSchema,
): number {
  const configured = configSchema?.limits?.maxQueueWaitMs;
  if (configured == null || !Number.isSafeInteger(configured) || configured < 0) {
    return WORKSPACE_QUEUE_MAX_WAIT_MS;
  }
  return Math.min(WORKSPACE_QUEUE_MAX_WAIT_MS, configured);
}

export function resolveAttachedWorkspaceRequestTimeoutMs(
  configSchema?: CodeEnvironmentUserConfigSchema,
): number | undefined {
  const configured = configSchema?.limits?.maxRequestTimeoutMs;
  if (
    configured == null ||
    !Number.isSafeInteger(configured) ||
    configured < 1 ||
    configured > CODE_ENVIRONMENT_REQUEST_TIMEOUT_HARD_MAX_MS
  ) {
    return undefined;
  }
  return configured;
}

/**
 * Code API schedules each `.worktrees/<name>` as its own lane beneath the
 * checkout. Every request that is not routed into a lane is checkout-wide: it
 * waits for the running lanes and, while queued, holds back newer ones.
 */
const linkedWorktreeWorkingDirectorySchema: BoundedWorkingDirectorySchema = {
  ...attachedWorkingDirectorySchema,
  description: `${attachedWorkingDirectorySchema.description} Pass a linked worktree directory here (e.g. ".worktrees/fix-auth") rather than cd into it: different worktrees run in parallel. Any other call, with or without cwd, is checkout-wide: it waits for all running worktree calls and blocks new ones until it finishes, as do file tools on paths outside .worktrees/<name>. Use create_worktree and remove_worktree when available so siblings can keep running. Git maintenance and shell-based worktree lifecycle calls still require checkout-wide admission.`,
};

export function buildAttachedWorkspaceBashSchema(
  maxTimeoutMs: number = WORKSPACE_COMMAND_DEFAULT_TIMEOUT_MS,
  environment?: CodeWorkspaceDescriptor['environment'],
  linkedWorktrees = false,
  defaultTimeoutMs: number = WORKSPACE_COMMAND_DEFAULT_TIMEOUT_MS,
): NonNullable<LCTool['parameters']> {
  const effectiveMaxTimeoutMs = normalizeAttachedWorkspaceCommandTimeoutMax(maxTimeoutMs);
  return {
    type: 'object',
    properties: {
      ...bashSchema.properties,
      command: attachedCommandSchema,
      cwd:
        linkedWorktrees === true
          ? linkedWorktreeWorkingDirectorySchema
          : attachedWorkingDirectorySchema,
      timeoutMs: buildAttachedTimeoutSchema(effectiveMaxTimeoutMs, defaultTimeoutMs),
      ...(environment?.actions.length
        ? {
            environmentAction: {
              type: 'string',
              enum: [...environment.actions],
              description:
                'Run a fixed action defined by the machine owner. Supply this instead of command, args or cwd. Normal command approval rules still apply.',
            },
          }
        : {}),
    },
    required: environment?.actions.length ? [] : ['command'],
  };
}

export function workspaceTargetParameter(ids: string[]): {
  type: 'string';
  enum: string[];
  description: string;
} {
  return {
    type: 'string' as const,
    enum: ids,
    description:
      'Attached workspace ID for this call. Omit to use the default workspace. Paths and cwd are relative to the selected workspace.',
  };
}

export function resolveBashWorkspaceCapabilities(context: CodeExecutionContext): {
  available: boolean;
  defaultCanExecute: boolean;
} {
  const defaultCanExecute =
    context.environmentType !== 'attached' ||
    context.codeWorkspace?.operations.includes('execute_command') === true;
  return {
    defaultCanExecute,
    available:
      defaultCanExecute ||
      context.additionalCodeWorkspaces?.some(({ operations }) =>
        operations.includes('execute_command'),
      ) === true,
  };
}

/**
 * This definition is shared with agent metadata. LangChain's JSON Schema
 * dereferencer annotates schemas during validation, so each tool receives an
 * isolated mutable clone instead of mutating this shared definition.
 */
export const ATTACHED_WORKSPACE_BASH_SCHEMA: NonNullable<LCTool['parameters']> = Object.freeze(
  buildAttachedWorkspaceBashSchema(),
);

export interface CommandSecretsDescription {
  names?: readonly CommandSecretName[];
  /** Whether the selected computer can use them. */
  supported: boolean;
  /** The operator turned them off for this environment, so an update does not help. */
  disabled?: boolean;
}

/**
 * Names both versions: the worker offers secrets only to a Code API that forwards them, so an old
 * Code API and an old worker look the same from here, and neither reports its version.
 */
const COMMAND_SECRETS_UPDATE_HINT =
  ' Usually @librechat/code on that computer is older than 0.2.0, or the Code API behind it is older than v1.29.12, which only an admin can update. If a task needs one of these secrets, tell the person both. To update the computer, which has to run macOS, Linux or WSL2: run `npm install -g @librechat/code@latest` or `bun add -g @librechat/code@latest`, then `lc-code access` with your level. That restarts the worker; the install alone does not.';

function describeCommandSecrets(secrets?: CommandSecretsDescription): string {
  if (!secrets?.names?.length) return '';
  if (!secrets.supported) {
    const names = secrets.names.map(({ name }) => name).join(', ');
    const hint = secrets.disabled ? '' : COMMAND_SECRETS_UPDATE_HINT;
    return `\n\nThis agent has secrets that the selected computer cannot use: ${names}. Commands run without them.${hint}`;
  }
  const lines = secrets.names.map(({ name, hosts }) => `- $${name}: ${hosts.join(', ')}`);
  return `\n\nSecrets: each variable below holds a placeholder. The real value replaces it only in the headers of a request that a command sends over HTTPS to one of the hosts listed with it, for example curl -H "Authorization: Bearer $${secrets.names[0].name}". You cannot read the value. Do not put the placeholder in a URL, a request body or a file. Output shows [secret] in place of a value.\n${lines.join('\n')}`;
}

/**
 * Says which secrets a command did not get. The chat reads the first line, so its form is shared
 * with `COMMAND_RESULT_TRAILER`. Only one that the command or its output names counts: many
 * commands fail for reasons of their own, and the tool's description names all of them.
 */
function formatMissingSecrets(
  { own, unavailable }: Pick<SealAnswer, 'own' | 'unavailable'>,
  texts: string[],
): string {
  const isNamed = (name: string) => {
    const word = new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`);
    return texts.some((text) => word.test(text));
  };
  const theirs = own.filter(isNamed);
  const others = unavailable.filter(isNamed);
  return [
    ...(theirs.length > 0
      ? [
          `[own secrets needed: ${theirs.join(', ')}. Not set for this command. On their own computer, the person needs to save a value of their own for this agent. Never ask for the value in the chat.]`,
        ]
      : []),
    ...(others.length > 0
      ? [`[secrets not available: ${others.join(', ')}. Not set for this command.]`]
      : []),
  ]
    .map((line) => `\n${line}`)
    .join('');
}

export function buildAttachedWorkspaceBashDescription(
  enableToolOutputReferences: boolean,
  environment?: CodeWorkspaceDescriptor['environment'],
  nativeSandbox = false,
  detachedCommands = false,
  secrets?: CommandSecretsDescription,
): string {
  const base = [
    ATTACHED_WORKSPACE_BASH_INTRO,
    ...(nativeSandbox ? [ATTACHED_WORKSPACE_NATIVE_SANDBOX_SCRATCH] : []),
    ...(detachedCommands ? [ATTACHED_WORKSPACE_DETACHED_BACKGROUND] : []),
    ATTACHED_WORKSPACE_BASH_RULES,
  ].join('\n');
  const description = enableToolOutputReferences
    ? `${base}\n\n${BashToolOutputReferencesGuide}`
    : base;
  return (
    description +
    (environment
      ? `\n\nSelected project metadata (declared by the machine owner): ${JSON.stringify({ repo: environment.repo, ref: environment.ref })}. Named actions use the environmentAction parameter and the same approval rules as commands.`
      : '') +
    describeCommandSecrets(secrets)
  );
}

function quoteShellArgument(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/** The whole text that the shell gets for a command and its arguments. */
export function commandWithArguments(command: string, args: string[] | undefined): string {
  if (!args?.length) return command;
  return `bash -c ${quoteShellArgument(command)} -- ${args.map(quoteShellArgument).join(' ')}`;
}

function commandWithGitIdentity(
  command: string,
  identity: AgentGitIdentity | null | undefined,
): string {
  if (identity == null) return command;
  const name = identity.name.trim();
  const email = identity.email.trim();
  if (
    name.length === 0 ||
    name.length > 128 ||
    email.length === 0 ||
    email.length > 254 ||
    /[\0\r\n]/.test(name) ||
    /[\0\r\n]/.test(email)
  ) {
    throw new Error('Invalid agent Git identity');
  }
  return `export GIT_AUTHOR_NAME=${quoteShellArgument(name)} GIT_AUTHOR_EMAIL=${quoteShellArgument(email)} GIT_COMMITTER_NAME=${quoteShellArgument(name)} GIT_COMMITTER_EMAIL=${quoteShellArgument(email)}; ${command}`;
}

/** Apply authorship before the SDK prepares the script and its replay requests. */
export function createContextProgrammaticBashTool(
  authHeaders: NonNullable<
    Parameters<typeof createBashProgrammaticToolCallingTool>[0]
  >['authHeaders'],
  context?: CodeExecutionContext,
  identity?: AgentGitIdentity | null,
): DynamicStructuredTool {
  const attached = context?.environmentType === 'attached';
  const options: Parameters<typeof createBashProgrammaticToolCallingTool>[0] & {
    workspaceInstanceId?: string;
  } = {
    authHeaders,
    baseUrl: context?.baseUrl,
    executionProfile: context?.executionProfile,
    runtimeSessionHint: context?.runtimeSessionHint,
    ...(attached
      ? {
          workspaceId: context.codeWorkspace?.workspaceId,
          workspaceInstanceId: context.codeWorkspace?.workspaceInstanceId,
          runTimeoutMs: resolveAttachedWorkspaceProgrammaticTimeout(
            context.codeEnvironmentConfigSchema,
            context.codeWorkspace?.maxCommandTimeoutMs,
          ),
        }
      : {}),
  };
  const bashTool = createGitIdentityProgrammaticBashTool(options, attached ? identity : undefined);
  const configuredDefault = attached
    ? context.codeEnvironmentConfigSchema?.limits?.defaultCommandTimeoutMs
    : undefined;
  if (configuredDefault == null) return bashTool;

  const maxTimeoutMs = options.runTimeoutMs ?? WORKSPACE_COMMAND_DEFAULT_TIMEOUT_MS;
  const schema = structuredClone(bashTool.schema) as ReturnType<
    typeof createBashProgrammaticToolCallingSchema
  >;
  const minimumTimeoutMs = schema.properties.timeout.minimum;
  if (maxTimeoutMs < minimumTimeoutMs) {
    throw new Error(
      `Attached programmatic execution requires a timeout ceiling of at least ${minimumTimeoutMs} milliseconds. Use bash_tool for shorter command budgets.`,
    );
  }
  const defaultTimeoutMs = Math.max(
    minimumTimeoutMs,
    resolveAttachedWorkspaceCommandTimeoutDefault(configuredDefault, maxTimeoutMs),
  );
  schema.properties.timeout.default = defaultTimeoutMs;
  schema.properties.timeout.description = `Maximum wall-clock time in milliseconds for one sandbox run or replay iteration, not the total multi-round-trip task budget. Default: ${defaultTimeoutMs} milliseconds when timeout is omitted. Accepted values above the configured cap are clamped before execution. Configured cap: ${maxTimeoutMs} milliseconds.`;
  bashTool.schema = schema;
  const execute = bashTool.func.bind(bashTool);
  bashTool.func = (input, ...args) => {
    const params = input as { timeout?: number };
    return execute({ ...params, timeout: params.timeout ?? defaultTimeoutMs }, ...args);
  };
  return bashTool;
}

/** Apply authorship before the SDK prepares the script and its replay requests. */
export function createGitIdentityProgrammaticBashTool(
  options: Parameters<typeof createBashProgrammaticToolCallingTool>[0],
  identity?: AgentGitIdentity | null,
): DynamicStructuredTool {
  const bashTool = createBashProgrammaticToolCallingTool(options);
  if (identity == null) return bashTool;
  const execute = bashTool.func.bind(bashTool);
  bashTool.func = (input, ...args) => {
    const params = input as { code: string };
    return execute({ ...params, code: commandWithGitIdentity(params.code, identity) }, ...args);
  };
  return bashTool;
}

function formatCommandResult(
  result: WorkspaceExecuteCommandResult,
  timeoutMs: number,
  maxTimeoutMs: number,
  cwd?: string,
): string {
  let output = '';
  if (result.stdout.length > 0) output += `stdout:\n${result.stdout}\n`;
  if (result.stderr.length > 0) output += `stderr:\n${result.stderr}\n`;
  if (output.length === 0) output = 'Command completed with no output.\n';
  const { durationMs, peakMemoryBytes, oomKilled } = result.resources ?? {};
  if (result.exitCode != null) output += `[exit code: ${result.exitCode}]`;
  if (oomKilled === true) {
    output += `[killed: out of memory${peakMemoryBytes == null ? '' : `, peak memory about ${formatMemory(peakMemoryBytes)}`}]`;
  } else if (result.signal != null) {
    output += `[terminated by ${result.signal}]`;
  }
  if (result.timedOut) {
    output +=
      durationMs == null ? '[timed out]' : `[timed out after ${formatDuration(durationMs)}]`;
  }
  if (result.truncated) output += '[output truncated]';
  if (oomKilled === true) {
    output +=
      '\nThe machine ran out of memory and stopped this command. Before retrying, reduce its memory use, for example with fewer parallel jobs, and check for partial side effects.';
  }
  if (result.timedOut) {
    output += `\nCommand reached timeoutMs: ${timeoutMs}. Before retrying, check for partial side effects. Set timeoutMs explicitly up to ${maxTimeoutMs} milliseconds, or use run_in_background: true if available. Background execution uses the same timeout ceiling.`;
  }
  return `[starting directory: ${JSON.stringify(`workspace/${cwd ?? ''}`)}]\n${output}`;
}

export function createAttachedWorkspaceBashTool({
  baseUrl,
  authHeaders,
  workspaceId,
  workspaceInstanceId,
  environment,
  gitIdentity,
  maxTimeoutMs = WORKSPACE_COMMAND_DEFAULT_TIMEOUT_MS,
  defaultTimeoutMs = WORKSPACE_COMMAND_DEFAULT_TIMEOUT_MS,
  maxQueueWaitMs,
  codeApiMaxRetryWaitMs,
  maxRequestTimeoutMs,
  maxRunTimeoutMs,
  admission,
  minCommandAdmissionMs,
  linkedWorktrees = false,
  nativeSandbox = false,
  detachedCommands = false,
  onLaneGit,
  defaultCanExecute = true,
  additionalWorkspaces = [],
  sealSecrets,
  fetchImpl,
}: {
  baseUrl: string;
  authHeaders: () => Promise<Record<string, string>> | Record<string, string>;
  workspaceId: string;
  /** Receives the lane's branch and head when a finished command reports them, with the command's
   *  output. It is not awaited and must not throw: a failure here never changes the result. */
  onLaneGit?: (laneGit: WorkspaceLaneGit, output: string) => void;
  additionalWorkspaces?: readonly NonNullable<CodeExecutionContext['codeWorkspace']>[];
  defaultCanExecute?: boolean;
  workspaceInstanceId?: string;
  /** The worker runs each `.worktrees/<name>` in its own lane; a matching `cwd` is routed there. */
  linkedWorktrees?: boolean;
  /** The worker advertises its native SRT sandbox profile; describe its read-only filesystem. */
  nativeSandbox?: boolean;
  /** The worker negotiated detached commands; a background invocation is sent `detached`. */
  detachedCommands?: boolean;
  /** Seals the agent's secrets for one command. Absent where there are none or the worker cannot use them. */
  sealSecrets?: CommandSealer;
  environment?: CodeWorkspaceDescriptor['environment'];
  gitIdentity?: AgentGitIdentity | null;
  /** Effective admin/upstream ceiling already intersected with the protocol hard cap. */
  maxTimeoutMs?: number;
  /** Foreground timeout when omitted by the model; bounded by the effective ceiling. */
  defaultTimeoutMs?: number;
  /** Retry horizon across typed queue expirations, not an admission budget. */
  maxQueueWaitMs?: number;
  codeApiMaxRetryWaitMs?: number;
  /** Verified total HTTP budget; omission keeps the legacy per-attempt timeout. */
  maxRequestTimeoutMs?: number;
  /** Minimum time for command admission inside an opted-in HTTP budget. */
  minCommandAdmissionMs?: number;
  fetchImpl?: CodeBridgeFetch;
} & WorkspaceAdmissionOptions): DynamicStructuredTool {
  const effectiveMaxTimeoutMs = fitCommandTimeoutMaxToBudget(
    normalizeAttachedWorkspaceCommandTimeoutMax(maxTimeoutMs),
    Math.min(
      admission?.durableRequests === true ? Infinity : (maxRequestTimeoutMs ?? Infinity),
      maxRunTimeoutMs ?? Infinity,
    ),
    minCommandAdmissionMs,
  );
  const effectiveDefaultTimeoutMs = resolveAttachedWorkspaceCommandTimeoutDefault(
    defaultTimeoutMs,
    effectiveMaxTimeoutMs,
  );
  const schema = structuredClone(
    buildAttachedWorkspaceBashSchema(
      effectiveMaxTimeoutMs,
      defaultCanExecute ? environment : undefined,
      linkedWorktrees,
      effectiveDefaultTimeoutMs,
    ),
  );
  const targets = additionalWorkspaces.filter((workspace) =>
    workspace.operations.includes('execute_command'),
  );
  if (targets.length) {
    Object.assign(schema.properties ?? {}, {
      workspace: workspaceTargetParameter([
        ...(defaultCanExecute ? [workspaceId] : []),
        ...targets.map((target) => target.workspaceId),
      ]),
    });
  }
  const actions = defaultCanExecute ? (environment?.actions ?? []) : [];
  /** The selectors this tool checks itself stay accepted even where the schema omits them. */
  const parameters = new Set([
    ...Object.keys(schema.properties ?? {}),
    'workspace',
    'environmentAction',
  ]);
  const bashTool = tool(
    async (
      rawInput: {
        command?: string;
        environmentAction?: string;
        workspace?: string;
        args?: string[];
        cwd?: string;
        timeoutMs?: number;
        intent?: string;
      },
      config,
    ): Promise<[string, Record<string, never>]> => {
      const unknown = unknownArguments(rawInput, parameters);
      if (unknown.length > 0) {
        throw new Error(unknownArgumentsMessage(BashExecutionToolDefinition.name, unknown));
      }
      const target =
        rawInput.workspace == null || rawInput.workspace === workspaceId
          ? undefined
          : targets.find((workspace) => workspace.workspaceId === rawInput.workspace);
      if (rawInput.workspace != null && rawInput.workspace !== workspaceId && !target) {
        throw new Error('The requested workspace is no longer attached or cannot run commands.');
      }
      if (!target && !defaultCanExecute) {
        throw new Error('Choose an attached workspace that can run commands.');
      }
      const action = rawInput.environmentAction;
      if (target && action !== undefined) {
        throw new Error('Environment actions require the default workspace.');
      }
      const targetId = target?.workspaceId ?? workspaceId;
      const instance = target ? target.workspaceInstanceId : workspaceInstanceId;
      const lanes = target ? target.linkedWorktrees === true : linkedWorktrees;
      const detached = target ? target.detachedCommands === true : detachedCommands;
      if (action !== undefined) {
        if (
          !environment ||
          !actions.includes(action) ||
          rawInput.command !== undefined ||
          rawInput.args !== undefined ||
          rawInput.cwd !== undefined
        ) {
          throw new Error('Choose an advertised environment action without command, args or cwd.');
        }
      } else if (typeof rawInput.command !== 'string' || rawInput.command.trim().length === 0) {
        throw new Error('Supply a command or an advertised environment action.');
      }
      if (rawInput.timeoutMs != null && rawInput.timeoutMs > effectiveMaxTimeoutMs) {
        throw new Error(
          `Command timeout exceeds the deployment limit of ${effectiveMaxTimeoutMs} milliseconds.`,
        );
      }
      const command =
        action ??
        commandWithGitIdentity(commandWithArguments(rawInput.command!, rawInput.args), gitIdentity);
      const cwd = rawInput.cwd == null ? undefined : toWorkspaceRelativePath(rawInput.cwd);
      const background = config?.configurable?.[BACKGROUND_TOOL_INVOCATION_CONFIG_KEY] === true;
      const timeoutMs =
        rawInput.timeoutMs ?? (background ? effectiveMaxTimeoutMs : effectiveDefaultTimeoutMs);
      let selectedTimeoutMs = timeoutMs;
      let selectedMaxTimeoutMs = effectiveMaxTimeoutMs;
      const signal = config?.signal;
      const trace = {
        runId: config?.metadata?.run_id,
        workspaceId: targetId,
        signalPresent: signal != null,
      };
      const onAbort = (): void => {
        logger.debug('[BYOMCommand] invocation signal aborted', trace);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      logger.debug('[BYOMCommand] dispatch', { ...trace, aborted: signal?.aborted === true });
      try {
        let missing: Pick<SealAnswer, 'own' | 'unavailable'> = { own: [], unavailable: [] };
        const execute = (bypassCache?: boolean) =>
          executeWorkspaceTool({
            baseURL: baseUrl,
            ...(sealSecrets && {
              sealSecrets: async (wireRequest) => {
                const requestId = randomUUID();
                const answer = await sealSecrets(wireRequest, { requestId, bypassCache });
                missing = answer;
                return answer.sealed;
              },
            }),
            /** Passed as a supplier: a queued call outlives its minted token. */
            authHeaders,
            linkedWorktrees: lanes,
            request: {
              protocolVersion: 1,
              operation: 'execute_command',
              workspaceId: targetId,
              ...(instance ? { workspaceInstanceId: instance } : {}),
              command,
              ...(action && environment
                ? { environmentAction: { name: action, fingerprint: environment.fingerprint } }
                : {}),
              ...(cwd ? { cwd } : {}),
              timeoutMs,
              maxOutputBytes: DEFAULT_OUTPUT_BYTES,
              ...(detached && background && action === undefined ? { detached: true } : {}),
            },
            ...(admission?.durableRequests === true && rawInput.timeoutMs == null
              ? {
                  synchronousCommandFallback: {
                    timeoutMs,
                    minAdmissionMs: minCommandAdmissionMs,
                    onSelected: (fallbackTimeoutMs) => {
                      selectedTimeoutMs = fallbackTimeoutMs;
                      selectedMaxTimeoutMs = fallbackTimeoutMs;
                    },
                  },
                }
              : {}),
            signal,
            fetchImpl,
            ...(maxQueueWaitMs == null ? {} : { maxQueueWaitMs }),
            ...(codeApiMaxRetryWaitMs == null ? {} : { codeApiMaxRetryWaitMs }),
            ...(maxRequestTimeoutMs == null ? {} : { maxRequestTimeoutMs }),
            ...(maxRunTimeoutMs == null ? {} : { maxRunTimeoutMs }),
            ...(admission == null ? {} : { admission }),
          });
        /** The worker has a new key after a restart, and refuses before the command starts. */
        const result = await execute().catch((error: unknown) => {
          const isRefused =
            sealSecrets != null &&
            error instanceof WorkspaceToolHttpError &&
            error.upstreamCode === 'SECRETS_UNAVAILABLE';
          if (!isRefused || signal?.aborted === true) throw error;
          return execute(true);
        });
        if (result.operation !== 'execute_command') {
          throw new Error('Attached workspace returned an unexpected command result.');
        }
        logger.debug('[BYOMCommand] transport completed', trace);
        if (target == null && result.laneGit != null) {
          onLaneGit?.(result.laneGit, `${result.stdout}\n${result.stderr}`);
        }
        let content = formatCommandResult(result, selectedTimeoutMs, selectedMaxTimeoutMs, cwd);
        if (action === undefined && /^\s*cd(?:\s|$)/.test(rawInput.command!)) {
          content +=
            '\n[directory hint: For future commands scoped to a workspace subdirectory, pass cwd instead of a leading cd.' +
            (lanes
              ? ' A cd inside the script does not select a linked-worktree lane, so this call ran checkout-wide.'
              : '') +
            ' Keep cd for scripts that depend on shell state or need root access. This command was not rewritten; do not rerun it just to change cwd.]';
        }
        content += formatMissingSecrets(missing, [command, result.stdout, result.stderr]);
        return [content, {}];
      } finally {
        signal?.removeEventListener('abort', onAbort);
        logger.debug('[BYOMCommand] transport settled', {
          ...trace,
          aborted: signal?.aborted === true,
        });
      }
    },
    {
      name: BashExecutionToolDefinition.name,
      description:
        buildAttachedWorkspaceBashDescription(false, environment, nativeSandbox, detachedCommands) +
        (admission?.durableRequests === true
          ? '\nOlder servers may lower omitted timeouts to fit their synchronous transport budget. Explicit timeoutMs is never lowered.'
          : ''),
      schema,
      responseFormat: 'content_and_artifact',
    },
  ) as unknown as DynamicStructuredTool;
  attachedWorkspaceBashTools.add(bashTool);
  return bashTool;
}
