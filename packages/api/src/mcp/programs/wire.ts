/** How a program is asked for and written to, for both ends. */
export const PROGRAM_PATHS = {
  /** Starts a program. The answer goes on for as long as it runs, one message to a line. */
  open: '/api/agents/programs',
  /** Takes what is written to a program, and ends it (`DELETE`). */
  messages: '/api/agents/programs/messages',
} as const;

/** Names a program and the replica that runs it. */
export const PROGRAM_HEADER = 'x-librechat-program';
/** Counts what is written to a program, so that nothing which is sent again is written twice. */
export const PROGRAM_STEP_HEADER = 'x-librechat-program-step';

/** Why a program does not run. `place` is where it should. */
export const PROGRAM_FAILURES = {
  unknown_program: (place: string) => `the ${place} has no program of this name in its settings`,
  program_settings_differ: (place: string) =>
    `the ${place} and the web process have different settings for it, or different environment variables that they use`,
  program_person_unavailable: (place: string) =>
    `the ${place} did not find the account it runs for`,
  program_not_started: (place: string) => `it could not be started, see the log of the ${place}`,
  program_unavailable: (place: string) => `the ${place} could not be reached`,
  program_gone: () => 'the connection to it was lost',
} as const;

export type ProgramFailure = keyof typeof PROGRAM_FAILURES;

/** Says why a program does not run, and nothing that its settings or its output hold. */
export class ProgramError extends Error {
  constructor(
    readonly code: ProgramFailure,
    serverName: string,
    place: string,
  ) {
    super(
      `The program of the MCP server "${serverName}" is not running: ${PROGRAM_FAILURES[code](place)}`,
    );
    this.name = 'ProgramError';
  }
}

/** Whether the place of a program is away, which says nothing about the program. */
export const isPlaceAway = (error: unknown): boolean =>
  error instanceof ProgramError && error.code === 'program_unavailable';
