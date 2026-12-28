import { COMMAND_RESULT_MARKER, COMMAND_RESULT_TRAILER } from './previews';

/**
 * Reads the verdict the attached-workspace `bash_tool` writes into its output
 * (`formatCommandResult` in `packages/api/src/code/command.ts`):
 *
 *   stdout:\n<out>\n  stderr:\n<err>\n  [exit code: N][terminated by SIG][timed out][output truncated]
 *
 * A memory kill reads `[killed: out of memory]` in place of the signal. An optional
 * starting-directory header and memory/timeout/cwd guidance are preserved, and so are the lines
 * about missing secrets that can follow.
 *
 * The text alone does not prove where it came from: the sandbox `bash_tool`
 * shares the name and trims its output, so a sandbox command that prints
 * `[exit code: 1]` last yields the same shape. Callers must only parse output
 * of a call whose server-stamped `executor` is `attached_workspace`, and keep
 * the text heuristics otherwise.
 */
export interface CommandOutput {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  /** The machine ran out of memory and stopped the command. */
  outOfMemory: boolean;
  truncated: boolean;
  /** Non-zero exit, a terminating signal, a memory kill or a timeout. */
  failed: boolean;
  /** `head + stderr + trailer === output`, so a renderer can style each part
   *  without dropping any text. `head` is the stdout section (or the
   *  no-output notice), including any directory header; `stderr` keeps its label. */
  head: string;
  stderr: string;
  trailer: string;
  /** Secrets the command did without, because the person has saved no value of their own. */
  ownSecrets: string[];
}

const STARTING_DIRECTORY = /^\[starting directory: "workspace\/(?:[^"\\\r\n]|\\[^\r\n])*"\]\n/;
const STDOUT = 'stdout:\n';
const STDERR = 'stderr:\n';
const EMPTY = 'Command completed with no output.\n';

export function parseCommandOutput(output: string): CommandOutput | null {
  const match = COMMAND_RESULT_TRAILER.exec(output);
  if (match == null) {
    return null;
  }
  const body = output.slice(0, match.index + 1);
  const directoryLength = STARTING_DIRECTORY.exec(body)?.[0].length ?? 0;
  const content = body.slice(directoryLength);
  if (!content.startsWith(STDOUT) && !content.startsWith(STDERR) && content !== EMPTY) {
    return null;
  }
  let exitCode: number | null = null;
  let signal: string | null = null;
  let timedOut = false;
  let outOfMemory = false;
  let truncated = false;
  for (const [, code, name, memory, timeout] of match[1].matchAll(COMMAND_RESULT_MARKER)) {
    if (code != null) {
      exitCode = Number(code);
    } else if (name != null) {
      signal = name;
    } else if (memory != null) {
      outOfMemory = true;
    } else if (timeout != null) {
      timedOut = true;
    } else {
      truncated = true;
    }
  }
  /** The last label wins: output that itself prints `stderr:` is ambiguous,
   *  and styling too little as stderr is the safer mistake. Either way no
   *  text is dropped. */
  const labelAt = content.startsWith(STDERR)
    ? directoryLength
    : body.lastIndexOf(`\n${STDERR}`) + 1;
  const split = labelAt > 0 || content.startsWith(STDERR) ? labelAt : body.length;
  return {
    exitCode,
    signal,
    timedOut,
    outOfMemory,
    truncated,
    failed: (exitCode != null && exitCode !== 0) || signal != null || outOfMemory || timedOut,
    head: body.slice(0, split),
    stderr: body.slice(split),
    trailer: output.slice(match.index + 1),
    ownSecrets: match.groups?.own?.split(', ') ?? [],
  };
}
