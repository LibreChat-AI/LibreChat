/** What the client of a run says about a pause of it. */
interface PausableClient {
  /** The approval that is published, so that its person can decide on it. */
  readonly pendingApproval?: object | null;
  /** The approval of a bound event agent that is staged until its state is stored. */
  readEventActorSuspension?(): object | undefined;
}

/**
 * Whether the run waits for a person, so that its answer is not finished and must not be stored as
 * if it were. An event agent publishes its pause only after its state is stored; until then the
 * approval is staged.
 */
export function isPausedForApproval(client: PausableClient | null | undefined): boolean {
  return client?.pendingApproval != null || client?.readEventActorSuspension?.() != null;
}
