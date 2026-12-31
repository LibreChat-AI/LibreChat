import { createContext, useCallback, useContext, useMemo, useRef } from 'react';
import type { TMessage, CodeApprovalMode } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { QueuedMessageContext } from '../../core/steer/types';

/** Restores a message's text, attachments and compose-time context into the
 *  composer, or refuses (false) when the composer is occupied, unmounted, or
 *  showing another chat. A refusal means the caller must re-home the words
 *  somewhere else rather than drop them. */
export type RestoreToComposer = (
  text: string,
  files: TMessage['files'],
  context: QueuedMessageContext,
  originConversationId: string,
) => boolean;

/** Re-posts a conversation's spent run-end signal so its queue drain wakes. */
export type RewakeDrain = (conversationId: string) => void;

/** Sends what the composer holds, as its own button does. `false` when there was nothing to send. */
export type SubmitComposer = (options?: {
  sendUnchecked?: boolean;
  withoutFiles?: boolean;
}) => boolean;

export interface ComposerRestoreHost {
  /** The composer publishes its guarded restore here while it is mounted. */
  publish: (restore: RestoreToComposer | null) => void;
  /** Resolved at call time: a recovery round-trip can settle long after the
   *  composer that started it has gone. */
  restore: RestoreToComposer;
  /** The composer publishes its drain wake-up here while it is mounted. */
  publishRewake: (rewake: RewakeDrain | null) => void;
  /** Resolved at call time like `restore`; a no-op with no composer mounted,
   *  which leaves a queued row for the next run end or an explicit send. */
  rewakeDrain: RewakeDrain;
  /** The composer publishes its send here while it is mounted. */
  publishSubmit: (submit: SubmitComposer | null) => void;
  /** Resolved at call time like `restore`; `false` with no composer mounted. */
  submit: SubmitComposer;
  /** The composer publishes the code approval mode it shows, `null` for none. The returned
   *  function takes back this mode only, never one published since. */
  publishApprovalMode: (mode: CodeApprovalMode | null) => () => void;
  /** The mode this pane's composer shows now; `undefined` with no composer mounted. */
  readApprovalMode: () => CodeApprovalMode | null | undefined;
}

const refuse: RestoreToComposer = () => false;

const ComposerRestoreContext = createContext<ComposerRestoreHost>({
  publish: () => {},
  restore: refuse,
  publishRewake: () => {},
  rewakeDrain: () => {},
  publishSubmit: () => {},
  submit: () => false,
  publishApprovalMode: () => () => {},
  readApprovalMode: () => undefined,
});

/**
 * Lets surfaces outside the composer hand a message back to it: into the
 * draft, or into the queue with the drain woken to pick it up.
 *
 * The composer is a sibling of the message list, not its ancestor, so a
 * pending steer cancelled from the thread cannot reach the restore the queue
 * rail gets as a prop. The pane's host holds the reference instead, and both
 * sides read it here: the thread never reaches into composer state, and a
 * restore that resolves after the composer unmounted refuses rather than
 * writing into a dead form.
 */
export function ComposerRestoreProvider({ children }: { children?: ReactNode }): ReactNode {
  const restoreRef = useRef<RestoreToComposer | null>(null);
  const publish = useCallback((restore: RestoreToComposer | null) => {
    restoreRef.current = restore;
  }, []);
  const restore = useCallback<RestoreToComposer>(
    (text, files, context, originConversationId) =>
      restoreRef.current?.(text, files, context, originConversationId) ?? false,
    [],
  );
  const rewakeRef = useRef<RewakeDrain | null>(null);
  const publishRewake = useCallback((rewake: RewakeDrain | null) => {
    rewakeRef.current = rewake;
  }, []);
  const rewakeDrain = useCallback<RewakeDrain>((conversationId) => {
    rewakeRef.current?.(conversationId);
  }, []);
  const submitRef = useRef<SubmitComposer | null>(null);
  const publishSubmit = useCallback((submit: SubmitComposer | null) => {
    submitRef.current = submit;
  }, []);
  const submit = useCallback<SubmitComposer>(
    (options) => submitRef.current?.(options) ?? false,
    [],
  );
  const approvalRef = useRef<{ mode: CodeApprovalMode | null } | null>(null);
  const publishApprovalMode = useCallback((mode: CodeApprovalMode | null) => {
    const shown = { mode };
    approvalRef.current = shown;
    return () => {
      if (approvalRef.current === shown) approvalRef.current = null;
    };
  }, []);
  const readApprovalMode = useCallback(() => approvalRef.current?.mode, []);
  const value = useMemo(
    () => ({
      publish,
      restore,
      publishRewake,
      rewakeDrain,
      publishSubmit,
      submit,
      publishApprovalMode,
      readApprovalMode,
    }),
    [
      publish,
      restore,
      publishRewake,
      rewakeDrain,
      publishSubmit,
      submit,
      publishApprovalMode,
      readApprovalMode,
    ],
  );
  return (
    <ComposerRestoreContext.Provider value={value}>{children}</ComposerRestoreContext.Provider>
  );
}

export function useComposerRestoreHost(): ComposerRestoreHost {
  return useContext(ComposerRestoreContext);
}
