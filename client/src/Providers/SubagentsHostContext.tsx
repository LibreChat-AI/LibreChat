import { useCallback, useMemo, useRef, useState } from 'react';
import { useSetAtom } from 'jotai';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { CSSTransition } from 'react-transition-group';
import { createGenerationTransport } from '@librechat/chat';
import { SteerPart, ScrollToBottom } from '@librechat/chat/components';
import { ForkOptions, QueryKeys, dataService } from 'librechat-data-provider';
import { sideChatAtom, useFollowChat, setDefaultSubagentsHost } from '@librechat/chat/react';
import type {
  FollowedChat,
  SubagentsHost,
  MessagePartsHost,
  TaskContentScope,
  SubagentTaskContent,
  SubagentRetainedControl,
  SubagentNavigation,
  SubagentThreadRead,
  SubagentToolCallPart,
  SubagentJumpToLatestProps,
  SubagentContinueVariables,
  SubagentThreadReadOptions,
} from '@librechat/chat/react';
import type { ToolCallPartParams } from 'librechat-data-provider';
import {
  fetchStreamStatus,
  useToolCallPartQuery,
  useForkConvoMutation,
  useSubagentThreadQuery,
  useSubagentControlMutation,
  useSubagentThreadToolCallPartQuery,
} from '~/data-provider';
import {
  useSubagentTaskContentQuery,
  useSubagentToolContentQuery,
} from '~/data-provider/Subagents/content';
import ApprovalProvider from '~/components/Chat/Messages/Content/ApprovalContext';
import useNavigateToConvo from '~/hooks/Conversations/useNavigateToConvo';
import { runPlaygroundAction } from '~/components/Chat/Playground/state';
import { ARTIFACTS_SHEET_MAX_WIDTH } from '~/utils/breakpoints';
import { useConfiguredFooter } from '~/components/Chat/Footer';
import useScaledMaxWidth from '~/hooks/useScaledMaxWidth';
import { useChatTransport } from './ChatTransportContext';
import { useAgentsMapContext } from './AgentsMapContext';
import { useChatSettings } from './ChatSettingsContext';

/** Reads a shortened guidance message's full receipt, once the reader asks for it. */
function useRetainedControl(
  scope: TaskContentScope,
  invocationId: string,
  enabled: boolean,
): SubagentRetainedControl {
  const query = useQuery(
    [
      QueryKeys.subagentControlReceipt,
      scope.parentConversationId,
      scope.threadId,
      scope.taskId,
      invocationId,
    ],
    async () => {
      const response = await dataService.getSubagentControlReceipt(
        scope.parentConversationId,
        scope.threadId,
        scope.taskId,
        invocationId,
      );
      if (response.receipt.invocationId !== invocationId)
        throw new Error('subagent_control_identity_mismatch');
      return response;
    },
    { enabled, retry: 1, staleTime: Infinity, refetchOnWindowFocus: false },
  );
  return {
    message: query.data?.receipt.message,
    isFetching: query.isFetching,
    isError: query.isError,
    error: query.error,
    refetch: () => query.refetch({ cancelRefetch: false }),
  };
}

/** A task's recovered content, read only while `enabled`. */
function useTaskContent(
  scope: TaskContentScope,
  { enabled }: { enabled: boolean },
): SubagentTaskContent {
  const query = useSubagentTaskContentQuery(scope, { enabled });
  return {
    data: query.data,
    isFetching: query.isFetching,
    isError: query.isError,
    error: query.error,
    isUnavailable: query.isUnavailable,
    /** React Query settles a failed read into `isError` instead of rejecting. */
    refetch: () => query.refetch({ cancelRefetch: false }),
  };
}

function useThread(
  parentConversationId: string,
  threadId: string,
  taskId: string,
  { keepPreviousData, refetchInterval }: SubagentThreadReadOptions,
): SubagentThreadRead {
  const config =
    keepPreviousData == null && refetchInterval == null
      ? undefined
      : {
          ...(keepPreviousData == null ? {} : { keepPreviousData }),
          ...(refetchInterval == null ? {} : { refetchInterval }),
        };
  /** The panel's plain reads pass no options, so the query keeps its own schedule. */
  const args: Parameters<typeof useSubagentThreadQuery> =
    config == null
      ? [parentConversationId, threadId, taskId]
      : [parentConversationId, threadId, taskId, config];
  const query = useSubagentThreadQuery(...args);
  return {
    data: query.data,
    isLoading: query.isLoading,
    isFetching: query.isFetching,
    isError: query.isError,
    error: query.error,
    isPreviousData: query.isPreviousData,
    isReadinessPending: query.isReadinessPending,
    refetch: query.refetch,
  };
}

/**
 * Follows a child thread as a conversation: its messages through the parent-scoped route, and
 * the generation job that streams a background child, over the transport main chat streams on.
 */
function useThreadChat(
  parentConversationId: string,
  threadId: string,
  { live, enabled }: { live: boolean; enabled: boolean },
): FollowedChat {
  const { token } = useChatSettings().auth;
  const transport = useChatTransport();
  const generation = useMemo(
    () =>
      createGenerationTransport({
        wire: () => transport.stream({ token }),
        getStatus: fetchStreamStatus,
      }),
    [transport, token],
  );
  const loadMessages = useCallback(
    (cursor?: string) =>
      dataService.getSubagentThreadMessages(parentConversationId, threadId, {
        toolPreviews: true,
        cursor,
      }),
    [parentConversationId, threadId],
  );
  return useFollowChat({ id: threadId, transport: generation, loadMessages, live, enabled });
}

function useControl(
  handlers: Parameters<SubagentsHost['useControl']>[0],
): ReturnType<SubagentsHost['useControl']> {
  const mutation = useSubagentControlMutation(handlers);
  return { mutate: mutation.mutate, isLoading: mutation.isLoading };
}

function useContinueChat(
  handlers: Parameters<SubagentsHost['useContinueChat']>[0],
): ReturnType<SubagentsHost['useContinueChat']> {
  const mutation = useForkConvoMutation(handlers);
  const run = useSetAtom(runPlaygroundAction);
  return {
    mutate: ({ conversationId, messageId }: SubagentContinueVariables) =>
      run(() => mutation.mutate({ conversationId, messageId, option: ForkOptions.DIRECT_PATH })),
    isLoading: mutation.isLoading,
  };
}

function useToolCallPart(
  params: ToolCallPartParams,
  options: { enabled: boolean },
  revision?: string,
): SubagentToolCallPart {
  const query = useToolCallPartQuery(params, options, revision);
  return {
    data: query.data,
    isFetching: query.isFetching,
    isError: query.isError,
    error: query.error,
    refetch: query.refetch,
  };
}

function useNavigation(): SubagentNavigation {
  const { navigateToConvo } = useNavigateToConvo();
  const navigate = useNavigate();
  const setSideChat = useSetAtom(sideChatAtom);
  const sideChat = useChatSettings().config.sideChat === true;
  return {
    openConversation: (conversation) => navigateToConvo(conversation),
    openConversationId: (conversationId) => navigate(`/c/${encodeURIComponent(conversationId)}`),
    ...(sideChat && {
      openBeside: (conversation, text) => setSideChat({ conversation, text }),
    }),
  };
}

const ignoreMessage: ReturnType<MessagePartsHost['useMessagesAsk']> = () => undefined;
const useNoMessagesAsk: MessagePartsHost['useMessagesAsk'] = () => ignoreMessage;

/** A child conversation's parts host: an ask inside it never reaches the parent's messages view. */
function useChildPartsHost(host: MessagePartsHost): MessagePartsHost {
  return useMemo(() => ({ ...host, useMessagesAsk: useNoMessagesAsk }), [host]);
}

/** The transcript's jump-to-latest control with the app's fade: the button takes pointers and
 *  focus only once the enter transition has settled. */
function JumpToLatest({ visible, onClick, maximizeChatSpace }: SubagentJumpToLatestProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [isSettled, setIsSettled] = useState(false);
  return (
    <CSSTransition
      in={visible}
      timeout={{ enter: 300, exit: 180 }}
      classNames="scroll-animation"
      unmountOnExit={true}
      appear={true}
      nodeRef={ref}
      onEntered={() => setIsSettled(true)}
      onExit={() => setIsSettled(false)}
    >
      <ScrollToBottom
        ref={ref}
        scrollHandler={onClick}
        maximizeChatSpace={maximizeChatSpace}
        interactive={isSettled}
      />
    </CSSTransition>
  );
}

/** What subagent transcripts read from the app: the steer renderer and the jump-to-latest fade
 *  that still live here, the task-scoped reads and the agents map. Registered as the default when
 *  this module loads. */
export const appSubagentsHost: SubagentsHost = {
  renderSteer: (props) => <SteerPart {...props} />,
  renderJumpToLatest: (props) => <JumpToLatest {...props} />,
  useRetainedControl,
  useTaskContent,
  useToolContent: useSubagentToolContentQuery,
  useAgentsMap: useAgentsMapContext,
  useChildPartsHost,
  useThreadChat,
  useThreadToolContent: useSubagentThreadToolCallPartQuery,
  useThread,
  loadThread: (...args) => dataService.getSubagentThread(...args),
  useControl,
  useContinueChat,
  useToolCallPart,
  useNavigation,
  useSheetLayout: () => useScaledMaxWidth(ARTIFACTS_SHEET_MAX_WIDTH),
  useClearsFooter: useConfiguredFooter,
  renderApprovalScope: ({ scopeKey, children }) => (
    <ApprovalProvider key={scopeKey}>{children}</ApprovalProvider>
  ),
};

setDefaultSubagentsHost(appSubagentsHost);
