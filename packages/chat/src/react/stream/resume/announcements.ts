import { useRef, useEffect } from 'react';
import { useAtom } from 'jotai';
import { Constants } from 'librechat-data-provider';
import type { TSubmission } from 'librechat-data-provider';
import type { MutableRefObject } from 'react';
import type { OwedSuccessorState } from './successor';
import { resumeRequestsAtom } from '../../chat/resume';
import { useChatHost } from '../../chat/host';

/**
 * Matches the active-job list's own poll interval: answering an announcement
 * faster than the list can change it would only re-read the same snapshot.
 */
export const ACTIVE_JOB_REARM_INTERVAL_MS = 5_000;

/**
 * Re-arms the resume check when a run this pane did not start is announced (the active-job
 * list, an owed queued turn), may exist unannounced (a conversation the server continues by
 * itself), or when `resumeStream` asks for it, forcing the status read it is about to make
 * fresh first, and the history read too when a run is known.
 */
export function useResumeAnnouncements({
  conversationId,
  resumableEnabled,
  owed,
  processedConvoRef,
  answeredActiveJobRef,
  unannouncedRef,
  setExternalRunArm,
  setSubmission,
  routeConversationLoaded,
  isSubmissionUnplaced,
  hasActiveSubmissionForThisConvo,
  hasLiveSubmissionForThisConvo,
  attachedGenerationCreatedAt,
}: {
  conversationId: string | undefined;
  resumableEnabled: boolean;
  owed: OwedSuccessorState;
  processedConvoRef: MutableRefObject<string | null>;
  answeredActiveJobRef: MutableRefObject<{ conversationId: string; at: number } | null>;
  /** The conversation whose pending status read was armed with its history left as it is. */
  unannouncedRef: MutableRefObject<string | null>;
  setExternalRunArm: (update: (arm: number) => number) => void;
  setSubmission: (submission: TSubmission | null) => void;
  routeConversationLoaded: boolean;
  /** The installed submission may be this conversation's, which its history has yet to tell. */
  isSubmissionUnplaced: boolean;
  hasActiveSubmissionForThisConvo: boolean;
  hasLiveSubmissionForThisConvo: boolean;
  attachedGenerationCreatedAt: number | null;
}): void {
  const cache = useChatHost().useMessageCache();
  const {
    successorOwed,
    runsExpected,
    hasActiveJobForThisConvo,
    activeJobsUpdatedAt,
    receiptSignature,
  } = owed;
  /** Receipt state at the last arm, so history is refetched on a transition
   *  rather than on every heartbeat of an unchanged queued turn. */
  const lastArmedReceiptSignatureRef = useRef<string | null>(null);
  /** The conversation this pane was attached to a run in when the effect below last looked. */
  const attachedHereRef = useRef<string | null>(null);
  /** The conversation that was armed while the installed submission could not be placed. */
  const armedUnplacedRef = useRef<string | null>(null);

  /**
   * An arm releases a finished submission of this conversation, but not one it cannot place yet.
   * Such a one would read as attached as soon as the history places it, and block the check that
   * the arm asked for, so it is released then. The status is asked for after that, so whichever
   * run is current by then is the one found.
   */
  useEffect(() => {
    const armed = armedUnplacedRef.current;
    if (armed == null || (armed === conversationId && isSubmissionUnplaced)) {
      return;
    }
    armedUnplacedRef.current = null;
    if (
      armed !== conversationId ||
      !hasActiveSubmissionForThisConvo ||
      hasLiveSubmissionForThisConvo
    ) {
      return;
    }
    setSubmission(null);
    cache.refetchStreamStatus(armed);
    processedConvoRef.current = null;
    setExternalRunArm((arm) => arm + 1);
  }, [
    conversationId,
    isSubmissionUnplaced,
    hasActiveSubmissionForThisConvo,
    hasLiveSubmissionForThisConvo,
    setSubmission,
    cache,
    processedConvoRef,
    setExternalRunArm,
  ]);

  /**
   * Answer an active-job announcement for the conversation on screen.
   *
   * The announcement means "your history may have moved", not merely "re-open
   * the status query", so both reads this pane is about to make are forced
   * fresh first. Toggling `enabled` alone would not do it: an inactive status
   * answered less than `staleTime` ago is still fresh, and React Query would
   * hand back that cached "nothing running" and let the effect above record the
   * announcement as handled without ever attaching.
   *
   * History is invalidated for the same reason, and it matters whichever way
   * the status read lands. An external client may have completed whole turns
   * this pane never saw before starting the one now running: the resume
   * submission and `finalHandler` both build on this snapshot, so attaching
   * without it grafts the live turn onto a hole. And when the run turns out to
   * have already finished, the refetch is the entire repair: the messages
   * query disables refetch on focus, mount and reconnect, so nothing else would
   * ever collect those turns. The refetch also re-gates `messagesLoaded`, which
   * defers the effect above until the authoritative history has landed.
   */
  /**
   * Two announcement sources, one arm. The active-job list is the general one.
   * An owed queued turn is the specific one, and it must be able to arm on its
   * own: the run it announces can start and finish between two list polls, and
   * the status read this arm enables is the authoritative answer either way:
   * active attaches, inactive means the history refetch below is the repair.
   *
   * A third source names no run at all: a conversation the server continues by
   * itself, for a followed event. Nothing announces such a run before it exists
   * and the list misses one shorter than its poll gap, so the status is simply
   * asked again on every heartbeat. That read attaches to a run still going, and
   * its outcome names the reply of one already over.
   */
  const announced = hasActiveJobForThisConvo || successorOwed;
  const successorAnnounced = announced || runsExpected;
  useEffect(() => {
    if (!successorAnnounced) {
      answeredActiveJobRef.current = null;
      return;
    }
    if (!resumableEnabled || !conversationId) {
      return;
    }
    if (hasLiveSubmissionForThisConvo) {
      attachedHereRef.current = conversationId;
      return;
    }

    const answered = answeredActiveJobRef.current;
    const now = Date.now();
    const asked = answered != null && answered.conversationId === conversationId;
    const justDetached = attachedHereRef.current === conversationId;
    attachedHereRef.current = null;
    /**
     * An expected run has no moment of its own to be asked about, so it is asked about a full
     * heartbeat after the pane last knew its history was whole: when it first learned to
     * expect one (the mount's own status read has just answered), and when a run it was
     * attached to ended (that run wrote the history itself). Asking at either moment would
     * only repeat an answer already in hand.
     */
    if (!announced && (!asked || justDetached)) {
      answeredActiveJobRef.current = { conversationId, at: now };
      return;
    }
    if (asked && now - answered.at < ACTIVE_JOB_REARM_INTERVAL_MS) {
      return;
    }
    answeredActiveJobRef.current = { conversationId, at: now };

    if (announced) {
      console.log('[ResumeOnLoad] Active job announced without an attachment', { conversationId });
    }
    /**
     * A finished submission still installed here is the one thing standing
     * between this announcement and the attachment: it is what the check below
     * reads as "already attached", and what disables the status query. The run
     * it describes is over, so release it; a server-side continuation such as
     * a background tool dispatch finishing is a different generation, and the
     * resume path is what owns building the submission for it.
     */
    if (hasActiveSubmissionForThisConvo) {
      setSubmission(null);
    }
    armedUnplacedRef.current = isSubmissionUnplaced ? conversationId : null;
    cache.refetchStreamStatus(conversationId);
    /**
     * History is refetched only when this arm can actually change what the
     * pane shows: a run is listed (attachment is imminent and must not be
     * grafted onto a stale snapshot), or the receipts just transitioned (the
     * turn was admitted, or dropped after finishing inside a poll gap). A
     * long wait behind an unadmitted turn re-arms status on the heartbeat but
     * must not download the conversation again each time.
     *
     * An arm for an expected run alone says nothing about history: no run is
     * known to exist, and the status read decides whether one was missed. The
     * receipt signature is left as it was, so the first arm an owed turn causes
     * still reads as the transition it is. A run that read does find is marked
     * through `unannouncedRef`, and reads the history before it is attached to.
     */
    unannouncedRef.current = announced ? null : conversationId;
    if (announced) {
      const receiptsTransitioned = lastArmedReceiptSignatureRef.current !== receiptSignature;
      lastArmedReceiptSignatureRef.current = receiptSignature;
      if (hasActiveJobForThisConvo || receiptsTransitioned) {
        cache.invalidateMessages(conversationId);
      }
    }
    processedConvoRef.current = null;
    setExternalRunArm((arm) => arm + 1);
  }, [
    conversationId,
    resumableEnabled,
    successorAnnounced,
    announced,
    hasActiveJobForThisConvo,
    isSubmissionUnplaced,
    hasActiveSubmissionForThisConvo,
    hasLiveSubmissionForThisConvo,
    attachedGenerationCreatedAt,
    activeJobsUpdatedAt,
    receiptSignature,
    setSubmission,
    cache,
    processedConvoRef,
    answeredActiveJobRef,
    unannouncedRef,
    setExternalRunArm,
  ]);

  /**
   * An explicit `resumeStream` request takes the announcement's path: the
   * status read decides whether anything is running, and the effect above
   * builds the resume submission that `useResumableSSE` attaches through the
   * host transport. The request is consumed either way: one made while this
   * pane is already attached is answered by that attachment.
   */
  const [resumeRequests, setResumeRequests] = useAtom(resumeRequestsAtom);
  const resumeRequested = !!conversationId && resumeRequests.has(conversationId);
  useEffect(() => {
    if (!resumeRequested || !conversationId || !routeConversationLoaded) {
      return;
    }
    setResumeRequests((pending) => {
      const next = new Set(pending);
      next.delete(conversationId);
      return next;
    });
    if (!resumableEnabled || conversationId === Constants.NEW_CONVO) {
      return;
    }
    if (hasLiveSubmissionForThisConvo) {
      return;
    }
    /** A finished submission still installed reads as attached to the check above. */
    if (hasActiveSubmissionForThisConvo) {
      setSubmission(null);
    }
    cache.refetchStreamStatus(conversationId);
    cache.invalidateMessages(conversationId);
    unannouncedRef.current = null;
    processedConvoRef.current = null;
    setExternalRunArm((arm) => arm + 1);
  }, [
    conversationId,
    resumeRequested,
    routeConversationLoaded,
    setResumeRequests,
    resumableEnabled,
    hasActiveSubmissionForThisConvo,
    hasLiveSubmissionForThisConvo,
    setSubmission,
    cache,
    processedConvoRef,
    unannouncedRef,
    setExternalRunArm,
  ]);
}
