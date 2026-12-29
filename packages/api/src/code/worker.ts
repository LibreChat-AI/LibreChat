import type { CodeEnvironment } from '@librechat/data-schemas';

/** Whose computer a registered worker runs on. */
export type WorkerPrincipalType = NonNullable<CodeEnvironment['workerPrincipal']>['type'];

/** A worker, as the code environment that a run selected names it. */
export interface WorkerQuestion {
  environmentId?: string;
  workerId: string;
  /** Compared with the operator's address, and never called. */
  baseUrl: string;
  /** Asks the worker anew, for a selection that is about to be stored. */
  bypassCache?: boolean;
}
