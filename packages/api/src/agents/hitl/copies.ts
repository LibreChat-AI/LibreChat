import { Constants, executeHooks } from '@librechat/agents';
import type { HookCallback, HookRegistry, PreToolUseHookOutput } from '@librechat/agents';
import { DEFAULT_HOOK_TIMEOUT_MS, HOOK_TIMEOUT_GRACE_MS } from './hooks';
import { ARTIFACT_WRITE_TOOL_NAMES } from '~/exhibit/tools/names';

type ToolInput = Parameters<HookCallback<'PreToolUse'>>[0];

const EVENT = 'PreToolUse';
/** The person sees the paths in the arguments as well. This names a few of them in the question. */
const MAX_NAMED = 5;

function listCopied({ toolInput }: ToolInput): string[] {
  const files: unknown = toolInput?.from_workspace;
  return Array.isArray(files)
    ? files.flatMap((file: { path?: unknown } | null) =>
        typeof file?.path === 'string' ? [file.path] : [],
      )
    : [];
}

const describe = (paths: readonly string[]): string => {
  const more = paths.length - MAX_NAMED;
  const named = paths.slice(0, MAX_NAMED).join(', ');
  return `Reads from the workspace: ${named}${more > 0 ? ` and ${more} more` : ''}`;
};

/**
 * Copying a workspace file into an artifact follows the rules for reading that file. Every rule of
 * the run is asked about each path as if `read_file` were called with it, and the strictest answer
 * joins what the rules say of the call itself, so that a person is asked only once.
 *
 * Call it when all other rules of the run are registered. A run without any stays without.
 */
export function applyReadRulesToCopies(registry: HookRegistry, runId?: string): void {
  if (!registry.hasHookFor(EVENT, runId)) {
    return;
  }
  const limits = registry
    .getMatchers(EVENT, runId)
    .map(({ timeout }) => timeout ?? DEFAULT_HOOK_TIMEOUT_MS);

  const hook: HookCallback<'PreToolUse'> = async (input, signal) => {
    const paths = listCopied(input);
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
    const failed = answers.some((answer) => answer.failed === true);
    if (asked.length > 0) {
      const output: PreToolUseHookOutput = { decision: 'ask', reason: describe(asked) };
      return failed ? { ...output, failed } : output;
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
