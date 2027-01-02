import { logger } from '@librechat/data-schemas';
import { Providers, Run } from '@librechat/agents';
import { ErrorTypes } from 'librechat-data-provider';
import type { A2ARuntimeOptions, TAgentsEndpoint } from 'librechat-data-provider';
import type { AgentInputs, GenericTool, RunConfig } from '@librechat/agents';
import type { IAgentA2AContext } from '@librechat/data-schemas';
import type { ToolInputValidationError } from '../toolValidation';
import type { A2APausedTask, A2ATurn } from './model';
import type { A2AFileHost } from './files';
import type { A2AHost } from './card';
import { createAskUserQuestionTool } from '../hitl/askUserQuestionTool';
import { getSafeErrorMetadata } from '~/utils/errors';
import { SdkAgentRuntimeError } from '../sdk';
import { readA2AContext } from './context';
import { createA2AFetch } from './fetch';
import { connectA2AAgent } from './card';
import { A2ARunError } from './errors';
import { A2AChatModel } from './model';
import { cancelA2ATask } from './task';
import { StepCards } from './steps';
import { A2AFiles } from './files';

type RunGraphConfig = Extract<RunConfig['graphConfig'], { agents: unknown }>;
type HostConfig = Pick<RunConfig, 'runId' | 'hooks' | 'langfuse' | 'customHandlers'>;
type CompileOptions = RunGraphConfig['compileOptions'];

export interface A2ARunInput {
  runtimeId: string;
  agentId: string;
  options: A2ARuntimeOptions;
  /** Absent on a resumed run. */
  turn?: A2ATurn;
  resumed: boolean;
  canAsk: boolean;
  /** Bind the graph tool to consume a saved answer without accepting further questions. */
  answering?: boolean;
  files?: A2AFileHost;
  /** Whether there is a chat to show the remote agent's steps in. */
  showSteps?: boolean;
  signal?: AbortSignal;
  checkpointer?: NonNullable<CompileOptions>['checkpointer'];
  config: HostConfig;
  toolInputValidationErrors?: Map<string, ToolInputValidationError>;
  /** Called once `getA2ARunContext` has a new value for the run. */
  onContext?: () => void;
  onStart?: () => void;
}

/** The remote side's words can be in an error, so only what kind of error it is gets logged. */
export const a2aHost: A2AHost = {
  createFetch: createA2AFetch,
  log: (level, message, error) => logger[level](`[a2a] ${message}`, getSafeErrorMetadata(error)),
};

const models = new WeakMap<object, A2AChatModel>();
const contexts = new WeakMap<object, IAgentA2AContext>();
const pausedTasks = new WeakMap<object, Map<string, A2APausedTask>>();

const pauseKey = ({ runtimeId, taskId }: A2APausedTask): string => `${runtimeId}\0${taskId}`;

/** Tracks paused remote A2A tasks of a run (primary or subagent) so Stop or expiry can cancel them. */
export function registerA2APausedTasks(run: object, tasks: Map<string, A2APausedTask>): void {
  pausedTasks.set(run, tasks);
}

/** The paused remote A2A tasks waiting for an answer on this run, if any. */
export function getA2APausedTasks(run: object | null | undefined): A2APausedTask[] | undefined {
  if (run == null) return undefined;
  const tasks = pausedTasks.get(run);
  if (!tasks || tasks.size === 0) return undefined;
  return [...tasks.values()];
}

/** Validates stored paused remote task references (from Redis or Mongo JSON). */
export function parseA2APausedTasks(raw: unknown): A2APausedTask[] | undefined {
  let value = raw;
  if (typeof value === 'string') {
    if (!value) return undefined;
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (!Array.isArray(value)) return undefined;
  const tasks: A2APausedTask[] = [];
  for (const item of value) {
    if (
      item != null &&
      typeof item === 'object' &&
      'runtimeId' in item &&
      'taskId' in item &&
      typeof item.runtimeId === 'string' &&
      typeof item.taskId === 'string' &&
      item.runtimeId.length > 0 &&
      item.taskId.length > 0
    ) {
      tasks.push({ runtimeId: item.runtimeId, taskId: item.taskId });
    }
  }
  return tasks.length > 0 ? tasks : undefined;
}

/**
 * Tells each paused remote A2A agent to cancel its task. Fire-and-forget: returns immediately
 * without waiting for the remote server, so an unresponsive agent never holds up Stop or expiry.
 */
export function cancelPausedA2ATasks(
  tasks: readonly A2APausedTask[] | undefined,
  appConfig:
    | { endpoints?: { agents?: Pick<NonNullable<TAgentsEndpoint>, 'sdkRuntimes'> } }
    | null
    | undefined,
  host: A2AHost = a2aHost,
): void {
  if (!tasks?.length) return;
  const runtimes = appConfig?.endpoints?.agents?.sdkRuntimes;
  if (!runtimes) return;
  const seen = new Set<string>();
  for (const task of tasks) {
    const key = pauseKey(task);
    if (!task.runtimeId || !task.taskId || seen.has(key)) continue;
    seen.add(key);
    if (!Object.prototype.hasOwnProperty.call(runtimes, task.runtimeId)) continue;
    const configured = runtimes[task.runtimeId];
    if (!configured || !('a2a' in configured)) continue;
    const { a2a: options } = configured;
    void connectA2AAgent(options, host).then(
      (agent) => cancelA2ATask(agent, task.taskId, options.rpcTimeoutMs),
      (error) => host.log('debug', 'The paused remote task could not be canceled', error),
    );
  }
}

/** The remote context of a run, known from the first event on. It outlives a Stop or a failure. */
export function getA2ARunContext(run: object | null | undefined): IAgentA2AContext | undefined {
  return run == null ? undefined : contexts.get(run);
}

/** Whether the remote agent's final answer contradicted text that the user had already seen. */
export function hasRevisedA2AAnswer(run: object | null | undefined): boolean {
  return run != null && models.get(run)?.revised === true;
}

/** The graph's entry of a remote agent, without the model that stands for it. */
export const createA2AAgentInputs = ({
  agentId,
  runtimeId,
  graphTools,
}: {
  agentId: string;
  runtimeId: string;
  graphTools: GenericTool[];
}): AgentInputs => ({
  agentId,
  graphTools,
  provider: Providers.OPENAI,
  /** Never called. It names no real host, so that a call by mistake reaches nobody. */
  clientOptions: {
    model: runtimeId,
    apiKey: 'none',
    configuration: { baseURL: 'http://a2a.invalid' },
  },
});

/**
 * Builds the run of a remote agent: the usual graph, with the remote agent as its model. Its
 * input is written out here, field by field, so nothing that a local agent carries (instructions,
 * tools, fallbacks, summarization) can come along when agents gain a new one.
 */
export async function createA2ARun({
  turn,
  files,
  config,
  canAsk,
  answering,
  signal,
  resumed,
  agentId,
  options,
  runtimeId,
  onContext,
  onStart,
  showSteps,
  checkpointer,
  toolInputValidationErrors,
}: A2ARunInput): ReturnType<typeof Run.create> {
  /** A caller that prepared no turn would otherwise send nothing, or the wrong thing. */
  if (!turn && !resumed) throw new SdkAgentRuntimeError('sdk_runtime_unavailable');
  if (turn && !files && !turn.text.trim()) throw new A2ARunError(ErrorTypes.A2A_FILES_UNSUPPORTED);
  const exchange = files && new A2AFiles(files);
  const graphTools: GenericTool[] = [];
  if (canAsk || answering) graphTools.push(createAskUserQuestionTool(toolInputValidationErrors));
  if (exchange) graphTools.push(exchange.createTool(signal));
  const run = await Run.create({
    ...config,
    returnContent: true,
    graphConfig: {
      type: 'standard',
      signal,
      ...(checkpointer != null ? { compileOptions: { checkpointer } } : {}),
      agents: [createA2AAgentInputs({ agentId, runtimeId, graphTools })],
    },
  });
  if (!run.Graph) throw new SdkAgentRuntimeError('sdk_runtime_invalid');
  const learn = (contextId: string) => {
    const context = readA2AContext({ runtimeId, contextId });
    if (context) contexts.set(run, context);
  };
  if (turn?.contextId) learn(turn.contextId);
  const pauses = new Map<string, A2APausedTask>();
  pausedTasks.set(run, pauses);
  const model = new A2AChatModel({
    host: a2aHost,
    turn,
    onStart,
    canAsk,
    signal,
    options,
    runtimeId,
    files: exchange,
    steps: showSteps && options.showSteps ? new StepCards(run.Graph, options) : undefined,
    onPause: (task) => {
      pauses.set(pauseKey(task), task);
    },
    onResume: (task) => {
      pauses.delete(pauseKey(task));
    },
    onContext: (contextId) => {
      learn(contextId);
      onContext?.();
    },
  });
  run.Graph.overrideModel = model;
  models.set(run, model);
  return run;
}
