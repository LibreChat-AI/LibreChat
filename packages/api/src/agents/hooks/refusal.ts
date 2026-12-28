import type { ErrorTypes } from 'librechat-data-provider';

/** What the sender is told. Nothing of the message is kept. */
export interface SubmissionRefusal {
  code: ErrorTypes.PLUGIN_REFUSED | ErrorTypes.PLUGIN_CHECK_FAILED;
  plugin: string;
  /** For readers of plain text, such as programs. */
  message: string;
  /** The plugin's own words. */
  reason?: string;
  canSend?: boolean;
  /** The check ran out of its time. */
  slow?: boolean;
}

/** A turn that a plugin did not let in. */
export class SubmissionRefusedError extends Error {
  readonly name = 'SubmissionRefusedError';
  readonly status = 400;

  constructor(readonly body: SubmissionRefusal) {
    super(body.message);
  }
}
