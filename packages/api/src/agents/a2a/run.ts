import { logger } from '@librechat/data-schemas';
import { Providers, Run } from '@librechat/agents';
import { ErrorTypes } from 'librechat-data-provider';
import type { AgentInputs, GenericTool, RunConfig } from '@librechat/agents';
import type { A2ARuntimeOptions } from 'librechat-data-provider';
import type { IAgentA2AContext } from '@librechat/data-schemas';
import type { ToolInputValidationError } from '../toolValidation';
import type { A2AFileHost } from './files';
import type { A2ATurn } from './model';
import type { A2AHost } from './card';
import { createAskUserQuestionTool } from '../hitl/askUserQuestionTool';
import { getSafeErrorMetadata } from '~/utils/errors';
import { SdkAgentRuntimeError } from '../sdk';
import { readA2AContext } from './context';
import { createA2AFetch } from './fetch';
import { A2ARunError } from './errors';
import { A2AChatModel } from './model';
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
  if (canAsk) graphTools.push(createAskUserQuestionTool(toolInputValidationErrors));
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
    onContext: (contextId) => {
      learn(contextId);
      onContext?.();
    },
  });
  run.Graph.overrideModel = model;
  models.set(run, model);
  return run;
}
