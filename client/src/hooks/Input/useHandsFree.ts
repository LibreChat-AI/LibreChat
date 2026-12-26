import { useRef, useEffect, useCallback } from 'react';
import { useAtomValue } from 'jotai';
import { Constants } from 'librechat-data-provider';
import { submissionByIndex, stopRequestedByConvoId } from '@librechat/chat/react';
import type { TMessage, TSubmission } from 'librechat-data-provider';
import type { Dictation } from './useDictation';
import { anyModalOpen } from '~/hooks/useKeyboardShortcuts';

/** Lets the last of the reply leave the speakers, so the microphone does not open on it. */
const RESUME_DELAY_MS = 500;

/**
 * Hands-free conversation: once the reply to a spoken message was read aloud to its end, the
 * microphone turns on again.
 *
 * The one thing remembered is the spoken turn whose reply is awaited, and forgetting it is all it
 * takes to end the conversation. Nothing else starts a take by itself, so whatever is not known to
 * be the end of that reply, in this composer, leaves the microphone off.
 */
export default function useHandsFree({
  index,
  enabled,
  dictation,
  conversationId,
  answering,
  getDraft,
}: {
  index: number;
  /** The switch is on, and so is every setting the conversation needs. */
  enabled: boolean;
  dictation: Dictation;
  conversationId: string;
  /** The run is waiting for an answer to a question, which is a turn of its own. */
  answering: boolean;
  getDraft: () => string;
}): {
  /** Takes a reply that was read aloud to its end. */
  resume: (message: TMessage) => void;
  /** Ends the conversation: the microphone stays off until it is turned on by hand. */
  end: () => void;
} {
  const { active, unattended, spokenTurns, stopToComposer } = dictation;
  const awaitedRef = useRef<TSubmission | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout>>();
  /** A take was started here and the browser has not opened the microphone for it yet. */
  const openingRef = useRef(false);
  const submission = useAtomValue(submissionByIndex(index));
  const stopped = useAtomValue(stopRequestedByConvoId(conversationId));

  const latestRef = useRef({ enabled, answering, dictation, getDraft });
  latestRef.current = { enabled, answering, dictation, getDraft };

  const end = useCallback(() => {
    awaitedRef.current = null;
    clearTimeout(timerRef.current);
    if (openingRef.current) {
      openingRef.current = false;
      latestRef.current.dictation.abandon();
    }
  }, []);

  /** The person turned to something else: whatever they said and did not send is dropped with it,
   *  recorded or still being transcribed. The take itself knows whether it is one of those. */
  const interrupt = useCallback(() => {
    end();
    latestRef.current.dictation.abandon();
  }, [end]);

  const resume = useCallback((message: TMessage) => {
    const spokenId = awaitedRef.current?.userMessage?.messageId;
    /* An earlier reply can still be playing when the next message is spoken over it, and an
       imported one may name no parent at all. */
    if (!spokenId || message.parentMessageId !== spokenId) {
      return;
    }
    awaitedRef.current = null;
    if (message.error === true || message.unfinished === true) {
      return;
    }
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      const latest = latestRef.current;
      if (
        latest.enabled &&
        !latest.answering &&
        document.visibilityState === 'visible' &&
        !anyModalOpen() &&
        latest.getDraft().trim() === ''
      ) {
        openingRef.current = latest.dictation.listen();
      }
    }, RESUME_DELAY_MS);
  }, []);

  /* Another turn, however it was sent, or a take started by hand: the reply awaited is no longer
     the one that will be heard. Before the effect below, which starts waiting for a new one.
     `useNewConvo` clears the atom to `{}` rather than `null`, so only a real submission with a
     user message counts as a new turn. */
  useEffect(() => {
    if (submission?.userMessage != null && submission !== awaitedRef.current) {
      interrupt();
    }
  }, [submission, interrupt]);
  useEffect(() => {
    if (active) {
      openingRef.current = false;
    }
    if (active || stopped != null || answering || !enabled) {
      end();
    }
  }, [active, stopped, answering, enabled, end]);

  const submissionRef = useRef(submission);
  submissionRef.current = submission;
  useEffect(() => {
    if (spokenTurns > 0 && latestRef.current.enabled && !latestRef.current.answering) {
      awaitedRef.current = submissionRef.current;
    }
  }, [spokenTurns]);

  /** A turn sent in a new chat gives it its id; any other change leaves for another chat. */
  const previousIdRef = useRef(conversationId);
  useEffect(() => {
    const previous = previousIdRef.current;
    previousIdRef.current = conversationId;
    const sent =
      (submissionRef.current?.userMessage != null ? submissionRef.current : null) ??
      awaitedRef.current;
    if (previous === conversationId || (previous === Constants.NEW_CONVO && sent != null)) {
      return;
    }
    interrupt();
  }, [conversationId, interrupt]);

  useEffect(() => {
    if (!enabled && unattended) {
      stopToComposer();
    }
  }, [enabled, unattended, stopToComposer]);

  useEffect(() => {
    if (!enabled) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') {
        return;
      }
      end();
      const { active: running, transcribing, cancel, hold } = latestRef.current.dictation;
      if (running || transcribing) {
        cancel();
      } else {
        hold();
      }
    };
    /* A page that is not drawn cannot measure silence either: the monitor runs on frames. */
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'hidden') {
        return;
      }
      if (openingRef.current) {
        end();
      } else if (latestRef.current.dictation.unattended) {
        latestRef.current.dictation.stopToComposer();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [enabled, end]);

  useEffect(() => end, [end]);

  return { resume, end: interrupt };
}
