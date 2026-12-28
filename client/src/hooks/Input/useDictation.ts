import { useRef, useMemo, useState, useEffect, useCallback } from 'react';
import { useToastContext } from '@librechat/client';
import { isFocusedChatPane } from '@librechat/chat';
import type { TAskFunction } from '~/common';
import useSpeechToText from './useSpeechToText';
import { globalAudioId } from '~/common';
import useLocalize from '../useLocalize';

/** How the in-flight transcription should be spent once recording ends. */
type StopMode = 'compose' | 'send' | 'cancel' | 'drop';

/** The part of a form a take is written into. */
export interface DictationField {
  getValues: (name: 'text') => string;
  setValue: (name: 'text', text: string, options?: { shouldValidate?: boolean }) => void;
  reset: (values: { text: string }) => void;
}

export interface Dictation {
  active: boolean;
  /** The app started the running take by itself, to go on with a hands-free conversation. */
  unattended: boolean;
  transcribing: boolean;
  /** The composer is free, but a discarded external request still owns STT. */
  startDisabled: boolean;
  /** Why the selected engine cannot record here, shown on the disabled mic. */
  unavailable?: string | null;
  elapsed: number;
  start: () => void;
  /** Start a take nobody pressed a button for. Answers whether the engine was asked to. */
  listen: () => boolean;
  /** Leave the words of a take that is waiting to be sent in the composer instead. */
  hold: () => void;
  /** Drop a hands-free take that was not sent yet, and leave the composer's text as it is, for a
   *  composer that moved on. A take started by hand goes on for as long as it records. */
  abandon: () => void;
  /** How many takes were sent as a turn of their own. Counts only those a pause or Send ended:
   *  Stop ends a hands-free conversation. */
  spokenTurns: number;
  /** Drop the take and restore whatever draft was there before. */
  cancel: () => void;
  /** Transcribe into the composer and stop, leaving the turn unsent. */
  stopToComposer: () => void;
  /** Transcribe and send in one action. */
  stopAndSend: () => void;
}

/**
 * Speech capture for the composer, owning the whole recording lifecycle so the
 * bar can hand its existing buttons over to it: `+` becomes cancel, the mic
 * becomes stop, and send transcribes and sends in one action.
 *
 * Stopping and sending are deliberately separate. Previously the only control
 * submitted whatever had been heard, with no way to review it first and no way
 * to back out at all.
 */
export default function useDictation({
  ask,
  duringRunSubmit,
  methods,
  isSubmitting,
  filesLoading = false,
  deferComposerReset = false,
  answerDraftId = null,
  disabled = false,
  autoSendText,
  handsFree = false,
  speechToText,
  shortcut = true,
  index = 0,
}: {
  ask: TAskFunction;
  /** Optional host route for a take that completes while generation is active. */
  duringRunSubmit?: (text: string) => boolean | void;
  methods: DictationField;
  isSubmitting: boolean;
  /** Attachments still uploading. Send and steer both refuse to submit while
   *  this is true, and a dictated turn must not be the one path that lets a
   *  half-uploaded file ride along. */
  filesLoading?: boolean;
  /** The accepted submission owns composer cleanup asynchronously. Keep this
   *  take spent while leaving its transcript until that owner confirms it. */
  deferComposerReset?: boolean;
  /** Active answer-mode draft key; changing it drops any in-flight take without resetting text. */
  answerDraftId?: string | null;
  /** Host-owned speech and composer gates, including settings hydration. */
  disabled?: boolean;
  /** Host-owned Auto Send Text preference. */
  autoSendText: number;
  /** Host-owned: replies are read aloud and answered by voice, so a take ends once it is sent. */
  handsFree?: boolean;
  /** Host-owned Speech to Text preference. */
  speechToText: boolean;
  /** Whether it answers the page's shortcut to dictate. */
  shortcut?: boolean;
  /** The chat pane this composer belongs to; only the focused pane answers the shortcut. */
  index?: number;
}): Dictation {
  const { setValue, reset, getValues } = methods;
  const localize = useLocalize();
  const { showToast } = useToastContext();
  /** The Auto Send Text setting, which submits a plain recording once its
   * transcript settles. A stop that was never asked to send still honours it. */
  const autoSendEnabled = autoSendText > -1;

  const existingTextRef = useRef<string>('');
  const takeIdRef = useRef(0);
  const isSubmittingRef = useRef(isSubmitting);
  isSubmittingRef.current = isSubmitting;
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const duringRunSubmitRef = useRef(duringRunSubmit);
  duringRunSubmitRef.current = duringRunSubmit;
  const filesLoadingRef = useRef(filesLoading);
  filesLoadingRef.current = filesLoading;
  const deferComposerResetRef = useRef(deferComposerReset);
  deferComposerResetRef.current = deferComposerReset;
  /** Read when the transcription lands, which is after the stop that set it.
   *  The speech hooks have no notion of cancelling or of deferring a send. */
  const modeRef = useRef<StopMode>('compose');
  /** One submission per take. Both the settle fallback below and a late
   *  auto-send callback can reach the same transcript, and whichever gets
   *  there first is the one that spends it. */
  const spentRef = useRef(false);
  /** Whether this take produced any words at all. A transcription that fails,
   *  or a take too short to reach the engine, reports nothing back and leaves
   *  the composer holding the draft that was there before recording, which an
   *  armed stop-and-send would then send as if it had been dictated. */
  const heardRef = useRef(false);
  /** Stop ended this take, which sends it under Auto Send Text but asks for nothing after it. */
  const stoppedRef = useRef(false);
  const [spokenTurns, setSpokenTurns] = useState(0);
  const endSentTakeRef = useRef(() => {});
  const submit = useCallback(
    (text: string) => {
      if (spentRef.current || !text) {
        return;
      }
      if (disabledRef.current) {
        /** Retain the transcript for manual send; lifting the hold must not replay this take. */
        spentRef.current = true;
        return;
      }
      const runSubmit = duringRunSubmitRef.current;
      if (isSubmittingRef.current && runSubmit == null) {
        showToast({ message: localize('com_ui_speech_while_submitting'), status: 'error' });
        return;
      }
      /* The transcript stays in the composer so the turn can be sent by hand
         once the upload finishes, rather than going out without its file. */
      if (filesLoadingRef.current) {
        showToast({ message: localize('com_ui_speech_while_uploading'), status: 'error' });
        return;
      }
      spentRef.current = true;
      const globalAudio = document.getElementById(globalAudioId) as HTMLAudioElement | null;
      if (globalAudio) {
        globalAudio.muted = false;
      }
      const submitted = runSubmit?.(text) ?? ask({ text });
      if (submitted === false) {
        spentRef.current = false;
        return;
      }
      endSentTakeRef.current();
      if (runSubmit == null && !stoppedRef.current) {
        setSpokenTurns((turns) => turns + 1);
      }
      if (deferComposerResetRef.current) {
        return;
      }
      reset({ text: '' });
      existingTextRef.current = '';
    },
    [ask, reset, showToast, localize],
  );
  const onTranscriptionComplete = useCallback(
    (text: string, takeId?: number) => {
      if (takeId != null && takeId !== takeIdRef.current) {
        return;
      }
      openingRef.current = false;
      const mode = modeRef.current;

      if (text) {
        heardRef.current = true;
      }

      if (mode === 'drop') {
        return;
      }

      if (mode === 'cancel') {
        /* The draft stays on the ref until a take is actually spent: an
           external transcription already in flight cannot be recalled, and
           clearing it at cancel time left this reset wiping the very draft the
           cancel had just put back. */
        reset({ text: existingTextRef.current });
        return;
      }

      /* Both engines report only the dictated words, not the draft before them. */
      const finalText = existingTextRef.current ? `${existingTextRef.current} ${text}` : text;

      if (mode === 'compose' && !autoSendEnabled) {
        if (finalText) {
          setValue('text', finalText, { shouldValidate: true });
        }
        existingTextRef.current = '';
        return;
      }

      submit(finalText);
    },
    [autoSendEnabled, reset, setValue, submit],
  );

  const setText = useCallback(
    (text: string, takeId?: number) => {
      if (takeId != null && takeId !== takeIdRef.current) {
        return;
      }
      if (modeRef.current === 'cancel' || modeRef.current === 'drop') {
        return;
      }
      if (text) {
        heardRef.current = true;
      }
      setValue('text', existingTextRef.current ? `${existingTextRef.current} ${text}` : text, {
        shouldValidate: true,
      });
    },
    [setValue],
  );

  const [settling, setSettling] = useState(false);
  const onTranscriptionSettled = useCallback((takeId?: number) => {
    if (takeId == null || takeId === takeIdRef.current) {
      openingRef.current = false;
      setSettling(false);
    }
  }, []);
  const { isListening, isLoading, startRecording, stopRecording, abortRecording, unavailable } =
    useSpeechToText(setText, onTranscriptionComplete, onTranscriptionSettled, autoSendText);

  const active = isListening === true;
  /* With Auto-transcribe on, the browser's recognizer listens on after a sent take, and would
     write down the reply being read aloud. */
  endSentTakeRef.current = () => {
    if (handsFree && active) {
      abortRecording();
    }
  };

  /* Bridges the gap between the recorder being told to stop and the upload
     starting: `isListening` clears synchronously, while the recorder's own
     `stop` event, which is what begins the transcription request, arrives a
     tick later. Without this the composer reads as idle for that tick and every
     control it had put away flashes back in and out again. */
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!active) {
      setElapsed(0);
      return;
    }
    const timer = setInterval(() => setElapsed((value) => value + 1), 1000);
    return () => clearInterval(timer);
  }, [active]);

  const [pendingSend, setPendingSend] = useState(false);
  /* A discarded request can remain in React Query's loading state until the
     network settles. It no longer owns the composer once cancel is pressed. */
  const [discarded, setDiscarded] = useState(false);

  const [unattended, setUnattended] = useState(false);
  /** Outlives the recording: the words of the take can still be on their way. */
  const startedByAppRef = useRef(false);
  /** Covers async mic startup (e.g. permission prompt) before `active` turns true. */
  const openingRef = useRef(false);
  const activeRef = useRef(active);
  activeRef.current = active;
  const isLoadingRef = useRef(isLoading === true);
  isLoadingRef.current = isLoading === true;
  if (active || isLoading === true) {
    openingRef.current = false;
  }
  const settlingRef = useRef(settling);
  settlingRef.current = settling;
  const pendingSendRef = useRef(pendingSend);
  pendingSendRef.current = pendingSend;

  /* A real abort, not a stop that throws the result away. The token invalidates
     callbacks from this take even if an external request settles later. */
  const drop = useCallback(() => {
    takeIdRef.current += 1;
    modeRef.current = 'drop';
    spentRef.current = true;
    openingRef.current = false;
    setDiscarded(true);
    setSettling(false);
    setPendingSend(false);
    abortRecording();
  }, [abortRecording]);

  /* Declared before the pending-send effect so an answer-mode exit in the same
     commit drops the take before an armed stop-and-send can read the restored draft. */
  const previousAnswerDraftIdRef = useRef(answerDraftId ?? null);
  useEffect(() => {
    const next = answerDraftId ?? null;
    if (previousAnswerDraftIdRef.current === next) {
      return;
    }
    previousAnswerDraftIdRef.current = next;
    /** Switching between a normal message and a question's answer box changes who owns
     *  the composer. Abort the speech engine when this composer has an opening, active,
     *  or in-flight take; otherwise invalidate stale callbacks without touching the engine. */
    if (
      openingRef.current ||
      activeRef.current ||
      isLoadingRef.current ||
      settlingRef.current ||
      pendingSendRef.current
    ) {
      drop();
      return;
    }
    takeIdRef.current += 1;
    modeRef.current = 'drop';
    spentRef.current = true;
  }, [answerDraftId, drop]);

  /* The engines only report a completed transcription when Auto Send Text is
     configured, so an explicit stop-and-send cannot wait for that callback:
     with the default setting it never arrives. Instead the send is armed here
     and spent once the take has fully settled, reading whatever the transcript
     put in the composer. */
  useEffect(() => {
    if (
      !pendingSend ||
      active ||
      isLoading === true ||
      settling ||
      spentRef.current ||
      previousAnswerDraftIdRef.current !== (answerDraftId ?? null)
    ) {
      return;
    }
    setPendingSend(false);
    /* Nothing was heard: the request failed, or the take never reached the
       engine. The engines report that themselves, so the send simply stands
       down rather than sending the pre-recording draft in its place. */
    if (!heardRef.current) {
      return;
    }
    submit(getValues('text') || '');
  }, [pendingSend, active, isLoading, settling, answerDraftId, submit, getValues]);

  const begin = useCallback(
    (startedByApp: boolean) => {
      if (disabled || unavailable != null || isLoading === true || settling) {
        /* Do not re-arm the canceled take before its late callback arrives. */
        return false;
      }
      const takeId = takeIdRef.current + 1;
      takeIdRef.current = takeId;
      modeRef.current = 'compose';
      spentRef.current = false;
      heardRef.current = false;
      stoppedRef.current = false;
      startedByAppRef.current = startedByApp;
      openingRef.current = true;
      setUnattended(startedByApp);
      setDiscarded(false);
      setPendingSend(false);
      existingTextRef.current = getValues('text') || '';
      startRecording(takeId, startedByApp);
      return true;
    },
    [disabled, getValues, isLoading, settling, startRecording, unavailable],
  );
  const start = useCallback(() => {
    begin(false);
  }, [begin]);
  const listen = useCallback(() => begin(true), [begin]);

  /* Only a running take can be stopped. The bar disables stop and send once a
     transcription is in flight, and this hook keeps the same boundary. */
  const stopWith = useCallback(
    (mode: StopMode) => {
      if (!activeRef.current || (mode === 'send' && disabledRef.current)) {
        return;
      }
      modeRef.current = mode;
      stoppedRef.current = mode === 'compose';
      setSettling(true);
      if (mode === 'send') {
        setPendingSend(true);
      }
      stopRecording();
    },
    [stopRecording],
  );

  const abandon = useCallback(() => {
    if (!spentRef.current && (startedByAppRef.current || (handsFree && !activeRef.current))) {
      drop();
    }
  }, [drop, handsFree]);
  const cancel = useCallback(() => {
    drop();
    modeRef.current = 'cancel';
    reset({ text: existingTextRef.current });
  }, [drop, reset]);
  const hold = useCallback(() => {
    spentRef.current = true;
  }, []);

  const stopToComposer = useCallback(() => stopWith('compose'), [stopWith]);
  const stopAndSend = useCallback(() => stopWith('send'), [stopWith]);

  useEffect(() => {
    if (!shortcut) {
      return;
    }
    const handleShortcut = (event: KeyboardEvent) => {
      if (
        disabled ||
        speechToText !== true ||
        !isFocusedChatPane(index) ||
        event.code !== 'KeyL' ||
        !event.shiftKey ||
        !event.altKey ||
        event.ctrlKey ||
        event.metaKey
      ) {
        return;
      }
      event.preventDefault();
      if (activeRef.current) {
        stopToComposer();
      } else {
        start();
      }
    };
    window.addEventListener('keydown', handleShortcut);
    return () => window.removeEventListener('keydown', handleShortcut);
  }, [disabled, index, shortcut, speechToText, start, stopToComposer]);

  /* Memoized so `memo(Bar)` has something that can compare equal: a fresh
     object here re-rendered the whole bar on every keystroke in the composer. */
  return useMemo(
    () => ({
      active,
      unattended: active && unattended,
      transcribing: !discarded && (isLoading === true || settling),
      startDisabled: disabled || isLoading === true || settling,
      unavailable,
      elapsed,
      start,
      listen,
      hold,
      abandon,
      spokenTurns,
      cancel,
      stopToComposer,
      stopAndSend,
    }),
    [
      active,
      unattended,
      discarded,
      disabled,
      isLoading,
      settling,
      unavailable,
      elapsed,
      start,
      listen,
      hold,
      abandon,
      spokenTurns,
      cancel,
      stopToComposer,
      stopAndSend,
    ],
  );
}
