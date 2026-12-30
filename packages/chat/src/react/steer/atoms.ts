import { atom } from 'jotai';
import { atomFamily } from 'jotai/utils';
import type { CodeApprovalMode } from 'librechat-data-provider';
import type { Atom, PrimitiveAtom, useStore } from 'jotai';
import type { GenerationProtocolVersion } from '../../core/protocol';
import type { Family } from './family';
import { escalatingSteerFamily, revealedQueuedTurnFamily, pendingSteersByConvoId } from './rows';

export { escalatingSteerFamily, revealedQueuedTurnFamily, pendingSteersByConvoId } from './rows';
export type { RevealedQueuedTurn } from './rows';

/** Client ids cancelled before the steer POST receives its authoritative id. */
export const pendingSteerCancelClientIdsFamily: Family<string[]> = atomFamily(
  (_conversationId: string) => atom<string[]>([]),
);

/**
 * Steer ids whose applied event landed in THIS session, pending their one-shot
 * receipt draw-in. `SteerPart` consumes its id on mount so the animation plays
 * exactly once, at the live chip to inline hand-off, never on reload, share, or
 * a later revisit. Global rather than per-conversation: steer ids are unique,
 * and the applied part renders in surfaces that don't know their convo id. */
export const liveAppliedSteerIdsAtom: PrimitiveAtom<string[]> = atom<string[]>([]);

/** Membership view of `liveAppliedSteerIdsAtom` so each `SteerPart` subscribes to
 *  its own id only: stamping/consuming one steer re-renders that part, not
 *  every mounted historical part in a long conversation. */
export const liveAppliedSteerFamily: Family<boolean, Atom<boolean>> = atomFamily(
  (steerId: string) =>
    atom((get) => steerId.length > 0 && get(liveAppliedSteerIdsAtom).includes(steerId)),
);

/**
 * Server steer ids whose `on_steer_applied` event already landed. The 202 ACK
 * and the SSE ride different connections, so the applied event can arrive
 * FIRST; the ACK handler checks this set and drops its local chip instead of
 * minting a `pending` chip whose only removal event has already passed. A late
 * ACK can land after the run's final event, so the set is capped
 * (`appendAppliedSteerIds`), never cleared.
 */
export const appliedSteerIdsByConvoId: Family<string[]> = atomFamily((_conversationId: string) =>
  atom<string[]>([]),
);

/** Optimistic ids the server has proven accepted via ACK or SYNC. Separate
 * from `appliedSteerIdsByConvoId`: accepted-but-still-queued steers must not
 * be suppressed by terminal conversion, but a late POST error must not
 * resurrect them after Cancel/Edit/Convert removes the visible chip. */
export const acceptedSteerClientIdsByConvoId: Family<string[]> = atomFamily(
  (_conversationId: string) => atom<string[]>([]),
);

/** Server generation epoch currently attached for each conversation. Stream
 * ids are conversation-scoped and reused by later turns; every mutation that
 * can affect a live run carries this value as an optimistic concurrency fence. */
export const activeGenerationCreatedAtByConvoId: Family<number | null> = atomFamily(
  (_conversationId: string) => atom<number | null>(null),
);

/** Negotiated behavior contract for the active generation. Missing echoes are
 * legacy by definition, so the safe default is always v1. */
export const activeGenerationProtocolVersionByConvoId: Family<GenerationProtocolVersion> =
  atomFamily((_conversationId: string) => atom<GenerationProtocolVersion>(1));

/**
 * The code approval mode the composer of a conversation shows, for the thread's rows to send a
 * steer under. `null` while it shows none, `undefined` while no composer is mounted.
 */
export const composerApprovalModeFamily: Family<CodeApprovalMode | null | undefined> = atomFamily(
  (_conversationId: string) => atom<CodeApprovalMode | null | undefined>(undefined),
);

const clearFamily = <Param>(family: {
  getParams(): Iterable<Param>;
  remove(param: Param): void;
}) => {
  for (const param of [...family.getParams()]) {
    family.remove(param);
  }
};

/** Drops every per-conversation steer atom, so the next read of any key starts from its
 *  default. Isolates tests that share the default store. */
export function resetSteerFamilies(): void {
  clearFamily(escalatingSteerFamily);
  clearFamily(revealedQueuedTurnFamily);
  clearFamily(pendingSteerCancelClientIdsFamily);
  clearFamily(liveAppliedSteerFamily);
  clearFamily(pendingSteersByConvoId);
  clearFamily(appliedSteerIdsByConvoId);
  clearFamily(acceptedSteerClientIdsByConvoId);
  clearFamily(activeGenerationCreatedAtByConvoId);
  clearFamily(activeGenerationProtocolVersionByConvoId);
  clearFamily(composerApprovalModeFamily);
}

type SteerStore = ReturnType<typeof useStore>;

/** Clears every steer atom from the given store and drops per-conversation family entries. */
export function clearSteerState(store: SteerStore): void {
  store.set(liveAppliedSteerIdsAtom, []);
  for (const param of [...escalatingSteerFamily.getParams()]) {
    store.set(escalatingSteerFamily(param), false);
  }
  for (const param of [...revealedQueuedTurnFamily.getParams()]) {
    store.set(revealedQueuedTurnFamily(param), null);
  }
  for (const param of [...pendingSteerCancelClientIdsFamily.getParams()]) {
    store.set(pendingSteerCancelClientIdsFamily(param), []);
  }
  for (const param of [...pendingSteersByConvoId.getParams()]) {
    store.set(pendingSteersByConvoId(param), []);
  }
  for (const param of [...appliedSteerIdsByConvoId.getParams()]) {
    store.set(appliedSteerIdsByConvoId(param), []);
  }
  for (const param of [...acceptedSteerClientIdsByConvoId.getParams()]) {
    store.set(acceptedSteerClientIdsByConvoId(param), []);
  }
  for (const param of [...activeGenerationCreatedAtByConvoId.getParams()]) {
    store.set(activeGenerationCreatedAtByConvoId(param), null);
  }
  for (const param of [...activeGenerationProtocolVersionByConvoId.getParams()]) {
    store.set(activeGenerationProtocolVersionByConvoId(param), 1);
  }
  for (const param of [...composerApprovalModeFamily.getParams()]) {
    store.set(composerApprovalModeFamily(param), undefined);
  }
  resetSteerFamilies();
}
