import type { TMessage } from 'librechat-data-provider';
import type { MutableRefObject } from 'react';

export async function simulateTextStream({
  text,
  baseMsg,
  shouldCancelStreamRef,
  getMessages,
  setMessages,
  setLatestMessage,
  delay = 15,
  chunkSize = 4,
}: {
  text: string;
  baseMsg: TMessage;
  shouldCancelStreamRef: MutableRefObject<boolean>;
  getMessages: () => TMessage[] | undefined;
  setMessages: (messages: TMessage[]) => void;
  setLatestMessage?: (message: TMessage) => void;
  delay?: number;
  chunkSize?: number;
}) {
  let currentText = '';
  const len = text.length;

  for (let i = 0; i < len; i += chunkSize) {
    if (shouldCancelStreamRef.current) {
      const abortedMsg = {
        ...baseMsg,
        text: currentText,
        unfinished: false,
        finish_reason: 'cancel',
        error: false,
      };
      const currentMsgs = getMessages() ?? [];
      const newMsgs = currentMsgs.map((m) => (m.messageId === baseMsg.messageId ? abortedMsg : m));

      if (!currentMsgs.find((m) => m.messageId === baseMsg.messageId)) {
        newMsgs.push(abortedMsg);
      }

      setMessages(newMsgs);
      if (setLatestMessage) {
        setLatestMessage(abortedMsg);
      }
      return;
    }

    currentText = text.substring(0, i + chunkSize);
    const updatedMsg = {
      ...baseMsg,
      text: currentText,
      unfinished: false,
      finish_reason: 'stop',
      error: false,
    };
    const currentMsgs = getMessages() ?? [];
    const newMsgs = currentMsgs.map((m) => (m.messageId === baseMsg.messageId ? updatedMsg : m));
    if (!currentMsgs.find((m) => m.messageId === baseMsg.messageId)) {
      newMsgs.push(updatedMsg);
    }
    setMessages(newMsgs);
    if (setLatestMessage) {
      setLatestMessage(updatedMsg);
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
  }

  const finalMsg = { ...baseMsg, text, unfinished: false, finish_reason: 'stop', error: false };
  const finalMsgs = (getMessages() ?? []).map((m) =>
    m.messageId === baseMsg.messageId ? finalMsg : m,
  );
  setMessages(finalMsgs);
  if (setLatestMessage) {
    setLatestMessage(finalMsg);
  }
}
