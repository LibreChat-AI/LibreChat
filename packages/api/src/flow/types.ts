import type { Logger } from 'winston';
export type FlowStatus = 'PENDING' | 'COMPLETED' | 'FAILED';

export interface FlowMetadata {
  [key: string]: unknown;
}

export interface FlowState<T = unknown> {
  type: string;
  status: FlowStatus;
  metadata: FlowMetadata;
  createdAt: number;
  callbackClaimed?: boolean;
  result?: T;
  error?: string;
  /** Additive wire field; older flow records retain the default Error name. */
  errorName?: string;
  completedAt?: number;
  failedAt?: number;
}

/** Keeps credentials out of the stored form of a flow. Both ways leave other flow types alone. */
export interface FlowSeal {
  seal: (state: FlowState) => Promise<FlowState>;
  /** Rejects where the stored form cannot be opened, as after the key was replaced. */
  open: (state: FlowState) => Promise<FlowState>;
}

export interface FlowManagerOptions {
  ttl: number;
  /** Maximum time a flow may remain PENDING. Defaults to the storage TTL. */
  monitorTimeout?: number;
  /** Flow types whose FAILED state should remain readable until the storage TTL expires. */
  retainedFailureTypes?: readonly string[];
  /** How credentials in a flow are stored. Without it a flow is stored as it is. */
  seal?: FlowSeal;
  ci?: boolean;
  logger?: Logger;
  redisScriptExecutor?: (
    script: string,
    options: { keys: string[]; arguments: string[] },
  ) => Promise<unknown>;
}
