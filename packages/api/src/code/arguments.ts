/**
 * Keys the host adds to a tool call outside any one tool's own parameters: the intent label and
 * the background flag. Both are read before the tool runs, so they are never unknown.
 */
const HOST_ARGUMENTS: readonly string[] = ['intent', 'run_in_background'];

/**
 * The top-level keys of `args` that `allowed` does not name. A tool that ignores such a key acts
 * on a target the caller did not mean, so workspace tools refuse the call instead. Arguments that
 * are not a plain object have no keys to check here; the tool's own validation reports them.
 */
export function unknownArguments(args: unknown, allowed: ReadonlySet<string>): string[] {
  if (args == null || typeof args !== 'object' || Array.isArray(args)) return [];
  return Object.keys(args).filter((key) => !allowed.has(key) && !HOST_ARGUMENTS.includes(key));
}

/**
 * The model-facing refusal for a call with unknown arguments. Nothing ran, so the model can retry
 * with the right shape; `worktree` gets the one routing hint a caller usually needs.
 */
export function unknownArgumentsMessage(tool: string, keys: readonly string[]): string {
  const names = keys.map((key) => JSON.stringify(key)).join(', ');
  const message = `${tool} does not accept ${keys.length === 1 ? 'the argument' : 'the arguments'} ${names}, so nothing was run. Remove ${keys.length === 1 ? 'it' : 'them'} and retry.`;
  if (!keys.includes('worktree')) return message;
  return `${message} To target a linked worktree, use a path under workspace/.worktrees/<name>/ for file tools, or cwd for bash_tool.`;
}
