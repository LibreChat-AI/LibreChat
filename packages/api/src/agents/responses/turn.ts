import type { ResponseStageInput, ResponsePersistenceDependencies } from './foreground';
import type { AgentExecutionEnrollment } from '../remote/lifecycle';
import type { ResponseExecutionRuntime } from './runtime';
import type { ResponseFileWrites } from './files';
import type { Response } from './types';
import {
  createResponseTerminal,
  createResponsePersistence,
  stageResponseResult,
} from './foreground';
import { getSafeErrorMetadata } from '~/utils/errors';
import { savedResponseFiles } from './files';

type TurnSaved = Awaited<ReturnType<ReturnType<typeof createResponsePersistence>['saveOutput']>>;
type TurnExecution = Parameters<ResponseExecutionRuntime['completeTurn']>[0]['execution'];
type TurnTerminal = ReturnType<typeof createResponseTerminal<TurnSaved, TurnExecution>>;

interface TurnSources {
  agents: Parameters<ResponseExecutionRuntime['completeTurn']>[0]['agents'];
  /** The files that the run's tools are saving. */
  fileWrites?: ResponseFileWrites;
}

type OpenInput = Omit<
  ResponseStageInput,
  'terminal' | 'response' | 'transport' | 'files' | 'asked' | 'onStored'
> &
  TurnSources;

export interface ResponseTurn {
  hooks: Omit<
    ResponseExecutionRuntime['hooks'],
    'beforeSettle' | 'afterSettle' | 'onSettlementError'
  > &
    Pick<TurnTerminal, 'beforeSettle' | 'afterSettle' | 'onSettlementError'>;
  beforeSettle: TurnTerminal['beforeSettle'];
  /** Call before the model runs: a run that is stopped or fails never gets to `stage`. */
  open(
    input: OpenInput & {
      /** The answer as far as it is written. */
      written: () => Response;
      /** Told when a turn that `ask` stored ends without an answer. Must not throw. */
      onUnanswered?: () => void;
    },
    deps: ResponsePersistenceDependencies,
  ): void;
  /** Stores what was asked, once, so that it is kept even if this server dies, and then tells open
   *  pages that its answer is on the way. Call when the model is about to answer. Does not throw:
   *  what fails here is stored when the run ends. */
  ask(
    execution: Pick<AgentExecutionEnrollment, 'signal' | 'track' | 'announceChat'>,
    deps: ResponsePersistenceDependencies,
  ): void;
  stage(
    input: Omit<Parameters<typeof stageResponseTurn>[0], 'runtime' | 'terminal'>,
    deps: ResponsePersistenceDependencies,
  ): Promise<void>;
}

/** Bind persistence, pause and terminal ownership once so callers cannot drop the runtime owner. */
export function createResponseTurn({
  runtime,
  ...options
}: Omit<Parameters<typeof createResponseTerminal>[0], 'completion'> & {
  runtime: ResponseExecutionRuntime;
}): ResponseTurn {
  const terminal = createResponseTerminal<TurnSaved, TurnExecution>({
    ...options,
    completion: runtime.completion,
  });
  let opened: { input: OpenInput; onUnanswered?: () => void } | undefined;
  let question: Promise<boolean> | undefined;
  const asked = () => question;
  return {
    hooks: {
      ...runtime.hooks,
      beforeSettle: terminal.beforeSettle,
      async afterSettle(execution, error) {
        const { terminalOutcome: outcome } = execution;
        if (question && (error != null || outcome === 'error' || outcome === 'aborted'))
          opened?.onUnanswered?.();
        return terminal.afterSettle(execution, error);
      },
      onSettlementError: terminal.onSettlementError,
    },
    beforeSettle: terminal.beforeSettle,
    open(input, deps) {
      const { fileWrites, agents, written, onUnanswered, ...turn } = input;
      opened = { input: { ...turn, agents }, onUnanswered };
      let persistence: ReturnType<typeof createResponsePersistence> | undefined;
      /** Most runs end as they should and never ask for it. */
      const keep = () =>
        (persistence ??= createResponsePersistence(
          {
            ...turn,
            asked,
            mcpIdentityRoots: turn.mcpIdentityRoots ?? agents,
            ...(fileWrites && {
              files: async () =>
                runtime.composeFiles(await savedResponseFiles(fileWrites, { pending: 'skip' })),
            }),
          },
          deps,
        ));
      terminal.open({
        prepare: (response) => keep().prepare(response),
        afterCommit: (response) => keep().completeCanonical(response),
        saveFailed: async (error) => {
          const response = runtime.failed(written(), error);
          await keep().saveConversation();
          await keep().saveInput();
          await keep().announce(await keep().saveOutput(response));
        },
      });
    },
    ask(execution, deps) {
      const stores = options.requestedStore === true || runtime.completion != null;
      /** A resumed run stored it when it paused. */
      if (question || !opened || !stores || runtime.hooks.resume || execution.signal.aborted)
        return;
      const { agents, ...turn } = opened.input;
      const store = async () => {
        const persistence = createResponsePersistence(
          { ...turn, mcpIdentityRoots: turn.mcpIdentityRoots ?? agents },
          deps,
        );
        await persistence.saveConversation();
        await persistence.saveInput();
        return true;
      };
      const logged = (message: string) => (error: unknown) => {
        options.logger.error(`[Responses API] ${message}`, getSafeErrorMetadata(error));
        return false;
      };
      question = store().catch(logged('Error storing the question early'));
      execution.track(
        question
          .then((stored) => (stored ? execution.announceChat() : undefined))
          .catch(logged('Error announcing the question')),
      );
    },
    stage(
      input: Omit<Parameters<typeof stageResponseTurn>[0], 'runtime' | 'terminal'>,
      deps: ResponsePersistenceDependencies,
    ) {
      return stageResponseTurn({ ...input, asked, runtime, terminal }, deps);
    },
  };
}

/** One composition point for ordinary completion, durable pause and resumed output. */
export async function stageResponseTurn(
  {
    runtime,
    run,
    execution,
    agents,
    ...input
  }: ResponseStageInput &
    TurnSources & {
      runtime: ResponseExecutionRuntime;
      run: Parameters<ResponseExecutionRuntime['completeTurn']>[0]['run'];
      execution: Parameters<ResponseExecutionRuntime['completeTurn']>[0]['execution'];
    },
  deps: ResponsePersistenceDependencies,
): Promise<void> {
  const { fileWrites } = input;
  const visibleOutputTokens = input.visibleOutputTokens ?? input.response.usage?.output_tokens ?? 0;
  const clientToolNames =
    input.clientToolNames ??
    new Set(
      input.response.tools?.flatMap((tool): string[] =>
        tool.type === 'function' && typeof tool.name === 'string' ? [tool.name] : [],
      ) ?? [],
    );
  const persistence = createResponsePersistence(
    {
      ...input,
      mcpIdentityRoots: input.mcpIdentityRoots ?? agents,
      clientToolNames,
      visibleOutputTokens: runtime.visibleOutputTokens(visibleOutputTokens),
      ...(fileWrites && {
        files: async () => runtime.composeFiles(await savedResponseFiles(fileWrites)),
      }),
    },
    deps,
  );
  await runtime.completeTurn(
    {
      run,
      execution,
      agents,
      buildPartial: () => input.response,
      visibleOutputTokens,
      turnContextPin: input.turnContext?.pin,
      persistence: {
        saveConversation: persistence.saveConversation,
        saveInput: persistence.saveInput,
        saveOutput: async (partial) => {
          await persistence.saveOutput(partial);
          input.onStored?.(partial);
        },
        prepareStopped: (stopped) => persistence.prepare(stopped, { saved: true }),
      },
    },
    async () => {
      stageResponseResult(
        { ...input, response: runtime.composeResponse(input.response) },
        persistence,
      );
    },
  );
}
