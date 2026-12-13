/**
 * True for the failures a code-execution sandbox reports about the requested
 * PATH, and only those. Deliberately narrow: a bare "not found" is also what
 * the sandbox emits for a missing interpreter (`python3: not found`), and
 * treating that as an absent file would hide a runner dependency the operator
 * needs to see.
 *
 * Reads that miss are an ordinary outcome — `create_file` reads the target
 * before writing so it can detect an overwrite — so callers use this to keep
 * an expected miss out of error-level logging and off the model's error path.
 */
export function isMissingSandboxPathError(reason: string): boolean {
  const message = reason.toLowerCase();
  return (
    message.includes('no such file or directory') ||
    message.includes('cannot access') ||
    message.includes('cannot find the path') ||
    message.includes('enoent')
  );
}

const CODE_API_STORED_NONE = 'CODE_API_STORED_NONE';

/**
 * The error an upload adapter throws when the Code API answered a request but its answer
 * confirms none of the files as stored: it refused every file, or named no stored file. The
 * code tells callers the request was delivered, so none reports it as one that never was.
 */
export function createCodeApiStoredNoneError(message: string): Error {
  return Object.assign(new Error(message), {
    name: 'CodeApiStoredNoneError',
    code: CODE_API_STORED_NONE,
  });
}

export function isCodeApiStoredNoneError(error: unknown): boolean {
  return (
    error != null &&
    typeof error === 'object' &&
    (error as { code?: unknown }).code === CODE_API_STORED_NONE
  );
}
