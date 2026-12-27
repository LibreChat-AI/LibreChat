import type { CommandSecretsRequest, SealedCommandSecrets } from '@librechat/code/secrets';
import type { WorkerQuestion } from '~/code/worker';

/** What a run may know of a secret: never a value, and not whether there is one. */
export interface CommandSecretName {
  name: string;
  hosts: string[];
}

export interface SealQuestion {
  agentId: string;
  worker: WorkerQuestion;
  request: CommandSecretsRequest;
  requestId: string;
}

/** Values for one command that only the computer it is sent to can open, and what is missing. */
export interface SealAnswer {
  sealed: SealedCommandSecrets | null;
  /** The person has to save a value of their own for these. */
  own: string[];
  /** An editor has to save these again, or this computer gets none. */
  unavailable: string[];
}
