import { useCallback, useMemo, useRef } from 'react';
import { useSetAtom, useAtomValue } from 'jotai';
import { useToastContext } from '@librechat/client';
import { useRecoilState, useRecoilValue } from 'recoil';
import { coveredByCompaction } from 'librechat-data-provider';
import { EventSubagentActivityGroup } from '@librechat/chat/components';
import {
  useAcceptRatingMutation,
  useUpdateFeedbackMutation,
} from 'librechat-data-provider/react-query';
import {
  setDefaultMessagesHost,
  useStreamedAttachments,
  revealedQueuedTurnFamily,
} from '@librechat/chat/react';
import type {
  ForkEvents,
  MessageFeedbackWrite,
  RatingAccept,
  MessageCopy,
  MessagesHost,
  MessageCopyInput,
  ForkPreferences,
  ForkConversation,
  MessageAudioProps,
} from '@librechat/chat/react';
import type { TMessage } from 'librechat-data-provider';
import {
  useLocalize,
  hasCopyableText,
  useNavigateToConvo,
  getMessageClipboardSource,
  useCopyMessageToClipboard,
} from '~/hooks';
import {
  useIsAnswering,
  useCachedMessages,
  useForkConvoMutation,
  useGetEndpointsQuery,
} from '~/data-provider';
import { useSelectedSender, useHideSelectedAuthor } from '~/components/Chat/Menus/Endpoints/shown';
import EventSubscription from '~/components/Chat/Messages/Content/EventSubscription';
import ScheduleNotice from '~/components/Chat/Messages/Content/ScheduleNotice';
import EventNotice from '~/components/Chat/Messages/Content/EventNotice';
import { runPlaygroundAction } from '~/components/Chat/Playground/state';
import EditMessage from '~/components/Chat/Messages/Content/EditMessage';
import useConversationSeenSource from '~/hooks/Conversations/seenSource';
import { autoScrollAtom, followResponseAtom } from '~/store/autoScroll';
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
import { getSessionPrincipal } from '~/utils/session';
import useClockFormat from '~/hooks/useClockFormat';
import { useShareContext } from './ShareContext';
import useAnswer from '~/hooks/Chat/answer';
import { enqueue } from '~/utils/queue';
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
  // Streaming rows can unmount without ever showing the copy action.
  return useMemo(() => {
    let available: boolean | undefined;
    return {
      copyToClipboard,
      get canCopy() {
        return (available ??= hasCopyableText({ ...clipboardSource, searchResults }));
      },
    };
  }, [clipboardSource, searchResults, copyToClipboard]);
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

function useAppMessageFeedback(conversationId: string, messageId: string): MessageFeedbackWrite {
  const { mutateAsync } = useUpdateFeedbackMutation(conversationId, messageId);
  return useCallback<MessageFeedbackWrite>(
    (payload, events) => {
      const owner = getSessionPrincipal();
      void enqueue(`feedback:${owner}:${conversationId}:${messageId}`, () => {
        if (owner == null || owner !== getSessionPrincipal()) {
          throw new Error('Feedback cancelled after account change');
        }
        return mutateAsync(payload);
      }).then(events.onSuccess, events.onError);
    },
    [conversationId, messageId, mutateAsync],
  );
}

function useAppAcceptRating(conversationId: string, messageId: string): RatingAccept {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const { mutateAsync } = useAcceptRatingMutation(conversationId, messageId);
  return useCallback<RatingAccept>(
    (call) => {
      /** On the request itself: the control that sent it is gone by the time it fails. */
      mutateAsync(call).catch(() =>
        showToast({ message: localize('com_ui_rating_fine_error'), status: 'error' }),
      );
    },
    [mutateAsync, localize, showToast],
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
  useAcceptRating: useAppAcceptRating,
  renderMessageAudio: (props) => <AppMessageAudio {...props} />,
  renderMessageUsage: (props) => <MessageUsage {...props} />,
  useScreenshotTarget: () => useScreenshot().screenshotTargetRef,
  useAutoScroll: () => useAtomValue(autoScrollAtom),
  useFollowResponse: () => useAtomValue(followResponseAtom),
  useSeenSource: useConversationSeenSource,
  useIsAnswering,
  useAnswer,
  useEndpointsConfig,
  useMaximizeChatSpace: () => useRecoilValue(store.maximizeChatSpace),
  useFlatThread: () => FLAT_THREAD,
  useHideSelectedAuthor,
  useSelectedSender,
  useAgentsMap: useAgentsMapContext,
  renderMessageEditor: (props) => <EditMessage {...props} />,
  renderPrivateText: (props) => <PrivateText {...props} />,
  renderEventSubscription: (props) => <EventSubscription {...props} />,
  renderEventNotice: (props) => <EventNotice {...props} />,
  renderScheduleNotice: (props) => <ScheduleNotice {...props} />,
  renderActivity: (props) => <EventSubagentActivityGroup {...props} />,
  useFileMap: useFileMapContext,
};

setDefaultMessagesHost(appMessagesHost);
