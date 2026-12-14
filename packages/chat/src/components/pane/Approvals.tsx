import { useEffect, useMemo } from 'react';
import { useStore } from 'jotai';
import type { ReactNode } from 'react';
import type { ApprovalResumeHost } from '../../react/approval';
import type { Chat } from '../../core/chat';
import { ApprovalResumeHostProvider, pendingApprovalActionFamily } from '../../react/approval';

export function Approvals({ chat, children }: { chat: Chat; children: ReactNode }): ReactNode {
  const store = useStore();
  const action = chat.pendingAction;
  const id = action?.conversationId ?? chat.conversationId;
  useEffect(() => {
    if (!action) return;
    const pending = pendingApprovalActionFamily(id);
    store.set(pending, action);
    return () => {
      if (store.get(pending) === action) store.set(pending, null);
    };
  }, [action, id, store]);
  const host = useMemo<ApprovalResumeHost>(
    () => ({
      readFields() {
        const pending = chat.pendingAction;
        return pending ? { conversationId: pending.conversationId ?? chat.conversationId } : null;
      },
      submitToolApproval({ actionId, decisions }, callbacks) {
        void chat
          .submitToolApprovals(actionId, decisions)
          .then(callbacks.onSuccess, callbacks.onError);
      },
      submitAskAnswer({ actionId, answer, answers }, callbacks) {
        const pending = chat.pendingAction;
        const output = answers ?? answer;
        if (
          pending?.actionId !== actionId ||
          pending.payload.type !== 'ask_user_question' ||
          output == null
        ) {
          callbacks.onError(new Error('Question is no longer pending'));
          return;
        }
        void chat
          .addToolOutput({ toolCallId: pending.payload.tool_call_id ?? actionId, output })
          .then(callbacks.onSuccess, callbacks.onError);
      },
      readMessages: () => ({
        messages: chat.messages,
        setMessages: (messages) => void chat.setMessages(messages),
      }),
    }),
    [chat],
  );
  return <ApprovalResumeHostProvider host={host}>{children}</ApprovalResumeHostProvider>;
}
