/** The part of `cross-spawn` that decides how Windows has to start a program. It ships no types. */
declare module 'cross-spawn/lib/parse.js' {
  import type { SpawnOptions } from 'node:child_process';

  interface ParsedCommand {
    command: string;
    args: string[];
    options: SpawnOptions;
    /** The program that was found, on Windows only. */
    file?: string | null;
  }

  export default function parse(
    command: string,
    args: string[],
    options: SpawnOptions,
  ): ParsedCommand;
}
