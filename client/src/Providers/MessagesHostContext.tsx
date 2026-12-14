import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useSetAtom, useAtomValue } from 'jotai';
import { useQueryClient } from '@tanstack/react-query';
import { useRecoilState, useRecoilValue } from 'recoil';
import { EventSubagentActivityGroup } from '@librechat/chat/components';
import { dataService, QueryKeys, coveredByCompaction } from 'librechat-data-provider';
import {
  setDefaultMessagesHost,
  useStreamedAttachments,
  revealedQueuedTurnFamily,
} from '@librechat/chat/react';
import type {
  ForkEvents,
  MessageFeedbackEvents,
  MessageFeedbackWrite,
  MessageCopy,
  MessagesHost,
  MessageCopyInput,
  ForkPreferences,
  ForkConversation,
  MessageAudioProps,
} from '@librechat/chat/react';
import type { TMessage } from 'librechat-data-provider';
import {
  hasCopyableText,
  useNavigateToConvo,
  getMessageClipboardSource,
  useCopyMessageToClipboard,
} from '~/hooks';
import { useSelectedSender, useHideSelectedAuthor } from '~/components/Chat/Menus/Endpoints/shown';
import { useForkConvoMutation, useCachedMessages, useGetEndpointsQuery } from '~/data-provider';
import EventSubscription from '~/components/Chat/Messages/Content/EventSubscription';
import { runPlaygroundAction } from '~/components/Chat/Playground/state';
import EditMessage from '~/components/Chat/Messages/Content/EditMessage';
import useConversationSeenSource from '~/hooks/Conversations/seenSource';
import useGetAddedConvo from '~/hooks/Conversations/useGetAddedConvo';
import { useOptionalMessagesOperations } from './MessagesViewContext';
import { PrivateText } from '~/components/Chat/Messages/PrivateText';
import { FLAT_THREAD } from '~/components/Chat/Messages/Thread/flag';
import DeleteDialog from '~/components/Chat/Messages/DeleteDialog';
import MessageAudio from '~/components/Chat/Messages/MessageAudio';
import MessageUsage from '~/components/Chat/Input/TokenUsage/Turn';
import { useFileMapContext } from '~/Providers/FileMapContext';
import { useScreenshot } from '~/hooks/ScreenshotContext';
import { useAgentsMapContext } from './AgentsMapContext';
import useClockFormat from '~/hooks/useClockFormat';
import { autoScrollAtom } from '~/store/autoScroll';
import { useShareContext } from './ShareContext';
import store from '~/store';

function useAppForkPreferences(): ForkPreferences {
  const [option, setOption] = useRecoilState(store.forkSetting);
  const [splitAtTarget, setSplitAtTarget] = useRecoilState(store.splitAtTarget);
  const [rememberOption, setRememberOption] = useRecoilState(store.rememberDefaultFork);
  return useMemo(
    () => ({
      option,
      setOption,
      splitAtTarget,
      setSplitAtTarget,
      rememberOption,
      setRememberOption,
    }),
    [option, setOption, splitAtTarget, setSplitAtTarget, rememberOption, setRememberOption],
  );
}

/** The events ride on the mutation's own callbacks, not `mutate`'s, so the fork still opens and
 *  reports when the row that started it unmounted before the server answered. */
function useAppForkConversation(): ForkConversation {
  const run = useSetAtom(runPlaygroundAction);
  const { navigateToConvo } = useNavigateToConvo();
  const events = useRef<ForkEvents | null>(null);
  const { mutate } = useForkConvoMutation({
    onSuccess: (data) => {
      navigateToConvo(data.conversation);
      events.current?.onSuccess();
    },
    onError: (error) => events.current?.onError(error),
  });
  return useCallback<ForkConversation>(
    (request, next) => {
      run(() => {
        events.current = next;
        mutate(request);
      });
    },
    [mutate, run],
  );
}

function useAppMessageCopy({ message, searchResults, variant }: MessageCopyInput): MessageCopy {
  const clipboardSource = useMemo(() => getMessageClipboardSource(message), [message]);
  const copyToClipboard = useCopyMessageToClipboard({
    ...clipboardSource,
    searchResults,
    variant: clipboardSource.variant ?? variant,
  });
  const canCopy = useMemo(
    () => hasCopyableText({ ...clipboardSource, searchResults }),
    [clipboardSource, searchResults],
  );
  return { copyToClipboard, canCopy };
}

function useAppGetMessages(): () => TMessage[] | undefined {
  return useOptionalMessagesOperations().getMessages;
}

const coveredMessages = new WeakMap<TMessage[], Set<string>>();

function useIsCompactionCovered(conversationId: string | null | undefined, messageId: string) {
  const select = useCallback(
    (rows: TMessage[]) => {
      let covered = coveredMessages.get(rows);
      if (!covered) {
        covered = coveredByCompaction(rows);
        coveredMessages.set(rows, covered);
      }
      return covered.has(messageId);
    },
    [messageId],
  );
  return useCachedMessages(conversationId ?? '', select).data === true;
}

function useAppConversationMessages(
  conversationId: string | null | undefined,
): TMessage[] | undefined {
  return useCachedMessages(conversationId ?? '').data;
}

type SavedFeedback = { target: string; data: Parameters<MessageFeedbackEvents['onSuccess']>[0] };

function useAppMessageFeedback(conversationId: string, messageId: string): MessageFeedbackWrite {
  const queryClient = useQueryClient();
  const target = JSON.stringify([conversationId, messageId]);
  const shown = useRef(target);
  const last = useRef<Promise<unknown>>(Promise.resolve());
  const latest = useRef(0);
  const saved = useRef<SavedFeedback | null>(null);
  useEffect(() => {
    shown.current = target;
  }, [target]);
  return useCallback(
    (payload, events) => {
      latest.current += 1;
      const write = latest.current;
      const current = () => write === latest.current && shown.current === target;
      const settled: MessageFeedbackEvents = {
        onSuccess: (data) => {
          if (!current()) {
            saved.current = { target, data };
            return;
          }
          saved.current = null;
          events.onSuccess(data);
        },
        onError: (error) => {
          if (!current()) {
            return;
          }
          const stored = saved.current;
          saved.current = null;
          if (stored?.target === target) {
            events.onSuccess(stored.data);
          }
          events.onError(error);
        },
      };
      const send = async () => {
        const data = await dataService.updateFeedback(conversationId, messageId, payload);
        queryClient.invalidateQueries([QueryKeys.messages, messageId]);
        queryClient.invalidateQueries([QueryKeys.insights]);
        queryClient.invalidateQueries([QueryKeys.insightsConversations]);
        return data;
      };
      last.current = last.current
        .then(send)
        .then(settled.onSuccess, settled.onError)
        .catch(() => null);
    },
    [conversationId, messageId, queryClient, target],
  );
}

function useAppHasPendingTurn(conversationId: string): boolean {
  return useAtomValue(revealedQueuedTurnFamily(conversationId)) != null;
}

/** Read-aloud follows the viewer's text-to-speech setting; off, the row draws no control. */
function AppMessageAudio(props: MessageAudioProps) {
  const textToSpeech = useRecoilValue<boolean>(store.textToSpeech);
  if (!textToSpeech) {
    return null;
  }
  return <MessageAudio {...props} />;
}

/** What the message list reads from the app: the viewer's clock format and fork defaults, the
 *  fork request, the rich-text copy, its auto-scroll preference, screenshot and seen reporting, the thread's
 *  file map, and the row pieces that still live here: the message body, wake-up card, owner's text, step
 *  limit notice, author header and the subagent activity group. Registered as the default when this module loads, so rows read it on every route, the
 *  shared view included. */
/** The endpoints config the message icons read; a public share link has none to fetch. */
function useEndpointsConfig() {
  const { isSharedConvo } = useShareContext();
  return useGetEndpointsQuery({ enabled: isSharedConvo !== true }).data;
}

export const appMessagesHost: MessagesHost = {
  renderDeleteDialog: (props) => <DeleteDialog {...props} />,
  useHour12: useClockFormat,
  useForkPreferences: useAppForkPreferences,
  useForkConversation: useAppForkConversation,
  useMessageCopy: useAppMessageCopy,
  useGetMessages: useAppGetMessages,
  useHasPendingTurn: useAppHasPendingTurn,
  useConversationMessages: useAppConversationMessages,
  useIsCompactionCovered,
  useGetAddedConvo,
  useStreamedAttachments,
  useMessageFeedback: useAppMessageFeedback,
  renderMessageAudio: (props) => <AppMessageAudio {...props} />,
  renderMessageUsage: (props) => <MessageUsage {...props} />,
  useScreenshotTarget: () => useScreenshot().screenshotTargetRef,
  useAutoScroll: () => useAtomValue(autoScrollAtom),
  useSeenSource: useConversationSeenSource,
  useEndpointsConfig,
  useMaximizeChatSpace: () => useRecoilValue(store.maximizeChatSpace),
  useFlatThread: () => FLAT_THREAD,
  useHideSelectedAuthor,
  useSelectedSender,
  useAgentsMap: useAgentsMapContext,
  renderMessageEditor: (props) => <EditMessage {...props} />,
  renderPrivateText: (props) => <PrivateText {...props} />,
  renderEventSubscription: (props) => <EventSubscription {...props} />,
  renderActivity: (props) => <EventSubagentActivityGroup {...props} />,
  useFileMap: useFileMapContext,
};

setDefaultMessagesHost(appMessagesHost);
