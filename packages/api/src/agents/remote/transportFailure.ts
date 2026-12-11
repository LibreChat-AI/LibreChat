const transportStatus = {
  execution_host_unavailable: 502,
  execution_receipt_unavailable: 503,
  execution_deadline: 504,
} as const;

/** Ingress may render a public protocol error only while its response is uncommitted. */
export class AgentTransportFailure extends Error {
  readonly status: 502 | 503 | 504;
  constructor(
    readonly code: keyof typeof transportStatus,
    readonly responseStarted: boolean,
  ) {
    super(code);
    this.name = 'AgentTransportFailure';
    this.status = transportStatus[code];
  }
}
