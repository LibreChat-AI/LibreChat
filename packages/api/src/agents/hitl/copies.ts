import { Constants, executeHooks } from '@librechat/agents';
import type { HookCallback, HookRegistry, PreToolUseHookOutput } from '@librechat/agents';
import { ARTIFACT_WRITE_TOOL_NAMES, listCopiedPaths } from '~/exhibit/tools/names';
import { DEFAULT_HOOK_TIMEOUT_MS, HOOK_TIMEOUT_GRACE_MS } from './hooks';

type Hook = HookCallback<'PreToolUse'>;
type Answers = NonNullable<PreToolUseHookOutput['allowedDecisions']>;
/** The answers that the rules for a call leave to the person, by the call. */
export type AnswerLimits = Map<string, Answers>;

const EVENT = 'PreToolUse';
/** Two agents of a run can have calls with the same id. */
const keyOf = ({ runId, executingAgentId, toolUseId }: Parameters<Hook>[0]): string =>
  JSON.stringify([runId, executingAgentId, toolUseId]);
/** The person sees the paths in the arguments as well. This names a few of them in the question. */
const MAX_NAMED = 5;

const describe = (paths: readonly string[]): string => {
  const more = paths.length - MAX_NAMED;
  const named = paths.slice(0, MAX_NAMED).join(', ');
  return `Reads from the workspace: ${named}${more > 0 ? ` and ${more} more` : ''}`;
};

const intersect = (sets: readonly (Answers | undefined)[]): Answers | undefined =>
  sets.reduce((left, set) =>
    left && set ? left.filter((one) => set.includes(one)) : (left ?? set),
  );

/**
 * Notes to which answers a rule limits the question about an artifact. Of several limits the run
 * keeps the last, so without this the ones for reading would replace those for the call itself.
 */
export function noteAnswerLimits(hook: Hook, limits: AnswerLimits): Hook {
  return async (input, signal) => {
    const output = await hook(input, signal);
    if (output.allowedDecisions && ARTIFACT_WRITE_TOOL_NAMES.includes(input.toolName)) {
      const key = keyOf(input);
      limits.set(key, intersect([output.allowedDecisions, limits.get(key)]) ?? []);
    }
    return output;
  };
}

/**
 * Copying a workspace file into an artifact follows the rules for reading that file. Every rule of
 * the run is asked about each path as if `read_file` were called with it, and the strictest answer
 * joins what the rules say of the call itself, so that a person is asked only once.
 *
 * Call it when all other rules of the run are registered. A run without any stays without.
 */
export function applyReadRulesToCopies(
  registry: HookRegistry,
  runId?: string,
  answerLimits: AnswerLimits = new Map(),
): void {
  if (!registry.hasHookFor(EVENT, runId)) {
    return;
  }
  const limits = registry
    .getMatchers(EVENT, runId)
    .map(({ timeout }) => timeout ?? DEFAULT_HOOK_TIMEOUT_MS);

  const hook: Hook = async (input, signal) => {
    const key = keyOf(input);
    const own = answerLimits.get(key);
    answerLimits.delete(key);
    const paths = listCopiedPaths(input.toolName, input.toolInput);
    if (paths.length === 0) {
      return {};
    }
    const answers = await Promise.all(
      paths.map((path, index) =>
        executeHooks({
          registry,
          signal,
          sessionId: input.runId,
          matchQuery: Constants.READ_FILE,
          timeoutMs: DEFAULT_HOOK_TIMEOUT_MS,
          input: {
            ...input,
            toolName: Constants.READ_FILE,
            toolInput: { path },
            toolUseId: `${input.toolUseId}:read:${index}`,
          },
        }),
      ),
    );
    const denied = answers.find(({ decision }) => decision === 'deny');
    if (denied) {
      return { decision: 'deny', reason: denied.reason };
    }
    /** The rule wants another file to be read, which this call cannot do. */
    if (answers.some(({ updatedInput }) => updatedInput !== undefined)) {
      return { decision: 'deny', reason: 'A rule changes how these files are read.' };
    }
    const asked = paths.filter((_path, index) => answers[index].decision === 'ask');
    const forReading = intersect(
      answers.map(({ decision, allowedDecisions }) =>
        decision === 'ask' ? allowedDecisions : undefined,
      ),
    );
    const allowedDecisions = forReading && intersect([forReading, own]);
    if (allowedDecisions?.length === 0) {
      return { decision: 'deny', reason: 'The rules for this call leave no answer to a person.' };
    }
    const failed = answers.some((answer) => answer.failed === true);
    if (asked.length > 0) {
      return {
        decision: 'ask',
        reason: describe(asked),
        ...(allowedDecisions && { allowedDecisions }),
        ...(failed && { failed }),
      };
    }
    /** Fails like the rule did, so that the run treats it as it does for a read. */
    if (answers.some(({ hasHookFailures }) => hasHookFailures === true)) {
      throw new Error('The rules for reading these files could not be checked');
    }
    return {};
  };

  registry.register(EVENT, {
    pattern: `^(?:${ARTIFACT_WRITE_TOOL_NAMES.join('|')})$`,
    /** Sees the arguments as another rule or the person has left them. */
    final: true,
    /** Both rounds of the rules, the ordinary and the final ones, have to fit in. */
    timeout: 2 * Math.max(...limits, DEFAULT_HOOK_TIMEOUT_MS) + HOOK_TIMEOUT_GRACE_MS,
    hooks: [hook],
  });
}
