import type { MouseEvent, ReactNode, RefObject } from 'react';
import type { SteeringControls } from '../../../react/steering/useSteering';
import DuringRunSendButton from '../DuringRunSendButton';
import SendButton from '../SendButton';
import StopButton from '../StopButton';

export interface ComposerActionsProps {
  /** The draft, so the slot can tell an empty composer from one with a steer to send. */
  text: string;
  /** The button the composer's form submits through, shared by send and the during-run send. */
  submitButtonRef: RefObject<HTMLButtonElement>;
  /** A turn is running in this conversation. */
  isSubmitting: boolean;
  /** The composer is the answer box of a paused ask, so it sends even while a turn runs. */
  answersAsk: boolean;
  /** Nothing to send to: no endpoint is selected. */
  hasEndpoint: boolean;
  steering: SteeringControls;
  isNewConversation: boolean;
  getText: () => string;
  /** The during-run send consumed the draft. */
  onConsumed: () => void;
  enterToSend: boolean;
  /** Files ready to go with the next message. */
  fileCount: number;
  /** A generated paste whose upload is pending can supply the during-run text. */
  hasInlinePaste?: boolean;
  /** Replies to quoted passages are staged, which are text of the message by themselves. */
  hasReplies?: boolean;
  /** Send is unavailable for a reason other than a running turn (loading files, locked, ...). */
  sendDisabled: boolean;
  /** The during-run send is unavailable (loading files, preparing from a URL). */
  duringRunDisabled: boolean;
  showStopButton: boolean;
  setShowStopButton: (value: boolean) => void;
  stop: (e: MouseEvent<HTMLButtonElement>) => void;
  canStop: boolean;
  /** Keeps Stop visible over the during-run send while a URL prepares the turn. */
  isPreparingFromUrl: boolean;
}

/** Idle send, or a during-run submit with Stop kept mounted for its keyboard shortcut. */
export default function ComposerActions({
  text,
  submitButtonRef,
  isSubmitting,
  answersAsk,
  hasEndpoint,
  steering,
  isNewConversation,
  getText,
  onConsumed,
  enterToSend,
  fileCount,
  hasInlinePaste = false,
  hasReplies = false,
  sendDisabled,
  duringRunDisabled,
  showStopButton,
  setShowStopButton,
  stop,
  canStop,
  isPreparingFromUrl,
}: ComposerActionsProps): ReactNode {
  const sendOwnsSlot =
    steering.duringRunActive && (text.trim() !== '' || hasInlinePaste || hasReplies);

  const stopButton = showStopButton ? (
    <StopButton
      stop={stop}
      setShowStopButton={setShowStopButton}
      canStop={canStop}
      hidden={sendOwnsSlot && !isPreparingFromUrl}
    />
  ) : null;

  const duringRunSlot = sendOwnsSlot ? (
    <>
      <DuringRunSendButton
        ref={submitButtonRef}
        text={text}
        hasInlinePaste={hasInlinePaste || hasReplies}
        steering={steering}
        isNewConversation={isNewConversation}
        getText={getText}
        onConsumed={onConsumed}
        disabled={duringRunDisabled}
        enterToSend={enterToSend}
      />
      {stopButton}
    </>
  ) : (
    stopButton
  );

  if (isSubmitting && !answersAsk && duringRunSlot != null) {
    return duringRunSlot;
  }
  if (!hasEndpoint) {
    /* Reserve the submit slot's exact resting/touch footprint so resolving the
       endpoint swaps SendButton in without shifting the action row height or
       adjacent controls. */
    return (
      <span
        aria-hidden="true"
        className="size-theme-control touch:size-theme-control-touch shrink-0"
      />
    );
  }
  return (
    <SendButton
      ref={submitButtonRef}
      text={text}
      fileCount={fileCount}
      hasReplies={hasReplies}
      disabled={sendDisabled || (isSubmitting && !answersAsk)}
    />
  );
}
