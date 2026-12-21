type CommandFailureReason =
  | 'workspace_busy'
  | 'capacity_exhausted'
  | 'allocation_failed'
  | 'startup_failed'
  | 'prerequisite_failed'
  | 'credential_failed'
  | 'wrapping_failed'
  | 'executor_rejected'
  | 'executor_unavailable'
  | 'executor_lost'
  | 'send_failed'
  | 'rpc_timeout'
  | 'cleanup_failed';

type CommandFailureCause =
  | 'ENOSPC'
  | 'EDQUOT'
  | 'ENOMEM'
  | 'EAGAIN'
  | 'EMFILE'
  | 'ENFILE'
  | 'ENOBUFS'
  | 'ENOENT'
  | 'ENOEXEC'
  | 'EACCES'
  | 'EPERM'
  | 'EROFS'
  | 'EIO'
  | 'E2BIG';

/**
 * What the model is told for each reason a worker gives for not running a command. A worker is
 * outside LibreChat's trust boundary, so its classification is matched exactly against these keys
 * and only the sentence here is ever shown.
 */
const COMMAND_FAILURE_REASONS: Readonly<Record<CommandFailureReason, string>> = {
  workspace_busy:
    'The workspace is busy with other work, so the command was not started. Retry once that work has finished.',
  capacity_exhausted:
    'The machine has no free command sandbox, so the command was not started. Retry once other commands have finished.',
  allocation_failed:
    'The machine could not set up a sandbox for the command, so it was not started.',
  startup_failed: 'The command sandbox failed to start, so the command was not run.',
  prerequisite_failed:
    'The machine is missing something this kind of command needs, so it was not run.',
  credential_failed: 'The credentials for the command could not be prepared, so it was not run.',
  wrapping_failed: 'The command could not be prepared for its sandbox, so it was not run.',
  executor_rejected: 'The command sandbox could not run the command.',
  executor_unavailable: 'The command sandbox is not available.',
  executor_lost:
    'The command sandbox stopped while handling the command, so its outcome is unknown. Check for partial side effects before retrying.',
  send_failed: 'The command could not be handed to its sandbox.',
  rpc_timeout:
    'The command sandbox did not answer in time, so the outcome of the command is unknown. Check for partial side effects before retrying.',
  cleanup_failed: 'The machine could not clean up after a command.',
};

const OUT_OF_DISK = 'The disk of the machine is full.';
const OUT_OF_HANDLES = 'The machine has run out of processes, open files or buffers.';
const MISSING = 'A program or directory it needs is missing on the machine.';
const DENIED = 'The machine denied permission.';

/** The operating system errors that get a sentence of their own; any other code is dropped. */
const COMMAND_FAILURE_CAUSES: Readonly<Record<CommandFailureCause, string>> = {
  ENOSPC: OUT_OF_DISK,
  EDQUOT: OUT_OF_DISK,
  ENOMEM: 'The machine is out of memory.',
  EAGAIN: OUT_OF_HANDLES,
  EMFILE: OUT_OF_HANDLES,
  ENFILE: OUT_OF_HANDLES,
  ENOBUFS: OUT_OF_HANDLES,
  ENOENT: MISSING,
  ENOEXEC: MISSING,
  EACCES: DENIED,
  EPERM: DENIED,
  EROFS: 'The filesystem of the machine is read-only.',
  EIO: 'The disk of the machine reported an I/O error.',
  E2BIG:
    'The command and its environment are too large to start. Shorten the command or move its input into a file.',
};

/** Why a worker could not run a command, reduced to the classifications LibreChat words itself. */
export interface WorkspaceCommandFailure {
  reason: CommandFailureReason;
  osCode?: CommandFailureCause;
}

function isReason(value: unknown): value is CommandFailureReason {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(COMMAND_FAILURE_REASONS, value)
  );
}

function isCause(value: unknown): value is CommandFailureCause {
  return (
    typeof value === 'string' && Object.prototype.hasOwnProperty.call(COMMAND_FAILURE_CAUSES, value)
  );
}

/** Rebuilds a `commandFailure` from an untrusted body: an unknown reason drops it, an unknown cause is left out. */
export function readCommandFailure(value: unknown): WorkspaceCommandFailure | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const reason = 'reason' in value ? value.reason : undefined;
  if (!isReason(reason)) return undefined;
  const osCode = 'osCode' in value ? value.osCode : undefined;
  return isCause(osCode) ? { reason, osCode } : { reason };
}

export function describeCommandFailure(failure: WorkspaceCommandFailure): string {
  const reason = COMMAND_FAILURE_REASONS[failure.reason];
  return failure.osCode == null ? reason : `${reason} ${COMMAND_FAILURE_CAUSES[failure.osCode]}`;
}
