import { ErrorTypes } from 'librechat-data-provider';
import { SdkAgentRuntimeError } from '../sdk';

export type A2AErrorCode =
  | ErrorTypes.A2A_REJECTED
  | ErrorTypes.A2A_TOO_LARGE
  | ErrorTypes.A2A_UNAVAILABLE
  | ErrorTypes.A2A_TASK_FAILED
  | ErrorTypes.A2A_FILES_UNSUPPORTED
  | ErrorTypes.A2A_HISTORY_UNSUPPORTED
  | ErrorTypes.A2A_QUESTION_UNSUPPORTED;

/** For API callers and the log. The web client localizes the code instead. */
const MESSAGES: Record<A2AErrorCode, string> = {
  [ErrorTypes.A2A_UNAVAILABLE]: 'The remote agent could not be reached or stopped answering.',
  [ErrorTypes.A2A_TASK_FAILED]: 'The remote agent reported that its task failed.',
  [ErrorTypes.A2A_REJECTED]: 'The remote agent refused or canceled the task.',
  [ErrorTypes.A2A_TOO_LARGE]: 'The message or the answer is too large for the remote agent.',
  [ErrorTypes.A2A_FILES_UNSUPPORTED]: 'The remote agent does not accept these attachments.',
  [ErrorTypes.A2A_QUESTION_UNSUPPORTED]:
    'The remote agent asked the user a question, which this request cannot answer.',
  [ErrorTypes.A2A_HISTORY_UNSUPPORTED]:
    'The request carries earlier messages that the remote agent would not see. Send one message.',
};

/** What an API caller's request is answered with. Anything not listed is the remote side's fault. */
const REFUSED = new Set<A2AErrorCode>([
  ErrorTypes.A2A_TOO_LARGE,
  ErrorTypes.A2A_FILES_UNSUPPORTED,
  ErrorTypes.A2A_HISTORY_UNSUPPORTED,
  ErrorTypes.A2A_QUESTION_UNSUPPORTED,
]);

/** A failed run of a remote agent. It never carries text of the remote agent or of its server. */
export class A2ARunError extends Error {
  readonly status: number;
  constructor(public readonly code: A2AErrorCode) {
    super(MESSAGES[code]);
    this.name = 'A2ARunError';
    this.status = REFUSED.has(code) ? 400 : 502;
  }
}

/** The refusals that a user can act on. The others are for the operator to look into. */
const BINDING_ERRORS: Partial<Record<SdkAgentRuntimeError['code'], ErrorTypes>> = {
  sdk_runtime_forbidden: ErrorTypes.SDK_RUNTIME_FORBIDDEN,
  sdk_runtime_unavailable: ErrorTypes.SDK_RUNTIME_UNAVAILABLE,
  sdk_runtime_tools_unsupported: ErrorTypes.SDK_RUNTIME_TOOLS_UNSUPPORTED,
  sdk_runtime_composition_unsupported: ErrorTypes.SDK_RUNTIME_COMPOSITION_UNSUPPORTED,
};

const RUNTIME_MESSAGES: Readonly<Record<string, string>> = {
  ...MESSAGES,
  [ErrorTypes.SDK_RUNTIME_FORBIDDEN]: 'Access to this agent runtime is not allowed.',
  [ErrorTypes.SDK_RUNTIME_UNAVAILABLE]: 'The SDK agent runtime is unavailable for this request.',
  [ErrorTypes.SDK_RUNTIME_INVALID]: 'This agent runtime is not configured correctly.',
  [ErrorTypes.SDK_RUNTIME_TOOLS_UNSUPPORTED]: 'This remote agent cannot use local tools.',
  [ErrorTypes.SDK_RUNTIME_COMPOSITION_UNSUPPORTED]:
    'This agent runtime cannot be combined with other agents.',
};

const MESSAGE_CODES: ReadonlyMap<string, string> = new Map(
  Object.entries(RUNTIME_MESSAGES).map(([code, message]) => [message, code]),
);

function getFailureType(error: unknown): ErrorTypes | undefined {
  if (error instanceof A2ARunError) return error.code;
  if (!(error instanceof SdkAgentRuntimeError)) return undefined;
  return BINDING_ERRORS[error.code] ?? ErrorTypes.SDK_RUNTIME_INVALID;
}

/** The typed payload the web client localizes, when one of the errors is a remote agent's. */
export function getA2AFailure(...errors: unknown[]): string | undefined {
  for (const error of errors) {
    const type = getFailureType(error);
    if (type) return JSON.stringify({ type });
  }
  return undefined;
}

/** The fixed safe reason for an A2A or SDK runtime error content part, if it is one. */
export function getA2AFailureMessage(part: unknown): string | undefined {
  if (part == null || typeof part !== 'object') return undefined;
  const raw: unknown = Reflect.get(part, 'error');
  if (typeof raw !== 'string' || !raw.startsWith('{')) return undefined;
  try {
    const parsed: { type?: unknown } | null = JSON.parse(raw);
    const type = parsed?.type;
    return typeof type === 'string' && Object.prototype.hasOwnProperty.call(RUNTIME_MESSAGES, type)
      ? RUNTIME_MESSAGES[type]
      : undefined;
  } catch {
    return undefined;
  }
}

/** The stable error code for a fixed A2A or SDK runtime reason string. */
export function getA2AFailureCode(message: string): string | undefined {
  return MESSAGE_CODES.get(message);
}
