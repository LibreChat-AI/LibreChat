import { useCallback, useContext, useMemo } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { useToastContext } from '@librechat/client';
import { useQueryClient } from '@tanstack/react-query';
import { AnimatedText } from '@librechat/chat/components';
import { QueryKeys, dataService } from 'librechat-data-provider';
import { setDefaultMessagePartsHost, pendingSteersByConvoId } from '@librechat/chat/react';
import { useRecoilCallback, useRecoilValue, useResetRecoilState, useSetRecoilState } from 'recoil';
import {
  liveAppliedSteerFamily,
  liveAppliedSteerIdsAtom,
  escalatingSteerFamily,
} from '@librechat/chat/react';
import type {
  ArtifactWriting,
  ExhibitPanel,
  LibraryArtifact,
  ToolCallChrome,
} from '@librechat/chat/react';
import type { RecoilValue } from 'recoil';
import type { TOptions } from 'i18next';
import type {
  MessagePartArtifactPanel,
  MessagePartsUserTextPreferences,
  MessagePartMessage,
  MessagePartsHost,
} from '~/hooks/Chat/contract';
import type { MessagesEditing } from './MessagesViewContext';
import type { TranslationKeys } from '~/hooks';
import type { Artifact } from '~/common';
import {
  getAppErrorSlots,
  getAppContentParts,
  getAppMarkdownSlots,
  getAppApprovalHooks,
  getAppPartRenderers,
  getAppMarkdownExtensions,
} from '~/components/Chat/Messages/Content/Parts/slots';
import {
  useShareContext,
  useMessageContext,
  useFileMapContext,
  useMessagesOperations,
  useMessagesConversation,
  useOptionalMessagesOperations,
} from '~/Providers';
import {
  draftAtom,
  exhibitAtom,
  openExhibitAtom,
  offerExhibitAtom,
  followExhibitAtom,
  settleExhibitAtom,
  ExhibitSlotContext,
} from '~/components/Exhibit/state';
import {
  useAppErrorEnvironment,
  useAppAgentBuilderAccess,
} from '~/components/Messages/Content/Error/host';
import { getToolCallAttachments } from '~/components/Chat/Messages/Content/toolCallAttachment';
import { artifactsUndocked, useAppToolArtifactClaim } from '~/components/Artifacts/state';
import { useToolCallPartQuery } from '~/data-provider/Messages/queries';
import useSmoothStreaming from '~/hooks/Messages/useSmoothStreaming';
import { ptcTraceByToolCallId, ptcTraceKey } from '~/hooks/SSE/ptc';
import useTranscriptAgent from '~/hooks/Agents/useTranscriptAgent';
import { sandboxStartingByToolCallId } from '~/hooks/SSE/sandbox';
import { useFileDownload } from '~/data-provider/Files/queries';
import { ARTIFACTS_SHEET_MAX_WIDTH } from '~/utils/breakpoints';
import { useMCPIconMap, useMCPServerNames } from '~/hooks/MCP';
import useLoadedSkill from '~/hooks/Skills/useLoadedSkill';
import useBalanceDisplay from '~/hooks/useBalanceDisplay';
import useScaledMaxWidth from '~/hooks/useScaledMaxWidth';
import { chatDirectionAtom } from '~/store/chatDirection';
import { showThinkingAtom } from '~/store/showThinking';
import { reportBoundaryError } from '~/lib/rum/logs';
import { fontSizeAtom } from '~/store/fontSize';
import { logger, openInNewTab } from '~/utils';
import { renderAgentAvatar } from '~/utils';
import { useLocalize } from '~/hooks';
import store from '~/store';

function useAppMessage(): MessagePartMessage {
  const { messageId, isSubmitting, isLatestMessage, nextType, conversationId, partIndex } =
    useMessageContext();
  return { messageId, isSubmitting, isLatestMessage, nextType, conversationId, partIndex };
}

function useAppMessagesEditing(): MessagesEditing {
  const { conversation } = useMessagesConversation();
  const { ask, getMessages, setMessages } = useMessagesOperations();
  return useMemo(
    () => ({ conversation, ask, getMessages, setMessages }),
    [conversation, ask, getMessages, setMessages],
  );
}

function useAppUserTextPreferences(): MessagePartsUserTextPreferences {
  const usernameDisplay = useRecoilValue<boolean>(store.UsernameDisplay);
  const enableUserMsgMarkdown = useRecoilValue<boolean>(store.enableUserMsgMarkdown);
  const collapseLongUserMessages = useRecoilValue<boolean>(store.collapseLongUserMessages);
  return useMemo(
    () => ({ usernameDisplay, enableUserMsgMarkdown, collapseLongUserMessages }),
    [usernameDisplay, enableUserMsgMarkdown, collapseLongUserMessages],
  );
}

function useAppArtifactPanel(artifactId: string): MessagePartArtifactPanel {
  const setVisible = useSetRecoilState(store.artifactsVisibility);
  const setArtifacts = useSetRecoilState(store.artifactsState);
  const setCurrentArtifactId = useSetRecoilState(store.currentArtifactId);
  const resetCurrentArtifactId = useResetRecoilState(store.currentArtifactId);
  const currentArtifactId = useRecoilValue(store.currentArtifactId);
  const registered = useRecoilValue(store.artifactByIdSelector(artifactId));
  const register = useCallback(
    (artifact: Artifact) =>
      setArtifacts((prev) => {
        const existing = prev?.[artifact.id];
        if (existing != null && existing.lastUpdateTime > artifact.lastUpdateTime) {
          return prev;
        }
        return { ...(prev ?? {}), [artifact.id]: artifact };
      }),
    [setArtifacts],
  );
  const open = useCallback(
    (id: string) => {
      setCurrentArtifactId(id);
      setVisible(true);
    },
    [setCurrentArtifactId, setVisible],
  );
  const close = useCallback(() => {
    resetCurrentArtifactId();
    setVisible(false);
  }, [resetCurrentArtifactId, setVisible]);
  /* A snapshot read, so the card does not subscribe to other files' or messages' flags. */
  const consumeJustResolved = useRecoilCallback(
    ({ snapshot, reset }) =>
      (messageId: string, fileId: string) => {
        const signal = store.previewJustResolved([messageId, fileId]);
        const flagged = snapshot.getLoadable(signal).valueMaybe() ?? false;
        if (flagged) {
          reset(signal);
        }
        return flagged;
      },
    [],
  );
  return { currentArtifactId, registered, register, open, close, consumeJustResolved };
}

/** Only a chat has a place for the panel. Elsewhere, such as on a share link, there is none. */
function useAppExhibitPanel(): ExhibitPanel | null {
  const hasSlot = useContext(ExhibitSlotContext);
  const exhibit = useAtomValue(exhibitAtom);
  const isCovered = useAtomValue(draftAtom) !== null;
  const open = useSetAtom(openExhibitAtom);
  const take = useSetAtom(offerExhibitAtom);
  const write = useSetAtom(followExhibitAtom);
  const settle = useSetAtom(settleExhibitAtom);
  const client = useQueryClient();
  /** There the panel covers the chat, so it opens only when asked for. */
  const isSheet = useScaledMaxWidth(ARTIFACTS_SHEET_MAX_WIDTH);
  const close = useCallback(() => open(null), [open]);
  const isUndocked = useAtomValue(artifactsUndocked);
  /** A snapshot read: the rows need not follow the artifacts of other messages. */
  const isFree = useRecoilCallback(
    ({ snapshot }) =>
      () => {
        const read = <T,>(state: RecoilValue<T>) => snapshot.getLoadable(state).valueMaybe();
        const isTaken =
          !isUndocked &&
          read(store.artifactsVisibility) === true &&
          read(store.currentArtifactId) != null;
        return !isSheet && !isTaken;
      },
    [isSheet, isUndocked],
  );
  const follow = useCallback(
    (writing: ArtifactWriting) => write(writing, isFree()),
    [write, isFree],
  );
  const offer = useCallback(
    (artifact: LibraryArtifact) => {
      take(artifact, isFree());
      /** For a panel that stays at the version the reader has chosen. */
      void client.invalidateQueries([QueryKeys.artifact, artifact.artifactId]);
    },
    [take, client, isFree],
  );
  const current = isCovered ? null : exhibit;
  return useMemo(
    () => (hasSlot ? { current, open, close, offer, follow, settle } : null),
    [hasSlot, current, open, close, offer, follow, settle],
  );
}

function useAppLiveAppliedSteer(steerId: string): [boolean, (steerId: string) => void] {
  const isLiveApplied = useAtomValue(liveAppliedSteerFamily(steerId));
  const setLiveAppliedIds = useSetAtom(liveAppliedSteerIdsAtom);
  const consume = useCallback(
    (id: string) =>
      setLiveAppliedIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : prev)),
    [setLiveAppliedIds],
  );
  return [isLiveApplied, consume];
}

/** Service and logging callbacks keep one identity for the page: the card's OAuth bind effect lists
 *  them as dependencies, so a catalog or locale change must not look like a new bind. */
const bindMCPOAuth: ToolCallChrome['bindMCPOAuth'] = (serverName) =>
  dataService.bindMCPOAuth(serverName);
const bindActionOAuth: ToolCallChrome['bindActionOAuth'] = (actionId) =>
  dataService.bindActionOAuth(actionId);
const logToolCallError: ToolCallChrome['logError'] = (message, error) => {
  logger.error(message, error);
};

function useAppToolCallChrome(): ToolCallChrome {
  const localize = useLocalize();
  const mcpServerNames = useMCPServerNames();
  const mcpIconMap = useMCPIconMap();
  return useMemo(
    () => ({
      localize: (key, values) => localize(key as TranslationKeys, values as TOptions | undefined),
      mcpServerNames,
      mcpIconUrl: (serverName: string) => mcpIconMap.get(serverName),
      bindMCPOAuth,
      bindActionOAuth,
      openUrl: openInNewTab,
      logError: logToolCallError,
      renderAttachments: (attachments) => getToolCallAttachments()(attachments),
    }),
    [localize, mcpServerNames, mcpIconMap],
  );
}

/** Fetches a file the signed-in user owns that a reply links to, as a URL the browser can save. */
function useAppFileDownload(fileId: string): () => Promise<string | undefined> {
  const user = useRecoilValue(store.user);
  const { refetch } = useFileDownload(user?.id ?? '', fileId, { direct: false });
  return useCallback(async () => (await refetch()).data, [refetch]);
}

/**
 * The host the app's own views supply: the Recoil and Jotai stores and the app providers. It is
 * registered as the default, so parts rendered outside a provider read the app's stores.
 */
export const appMessagePartsHost: MessagePartsHost = {
  useMessage: useAppMessage,
  renderMarkdown: (props) => getAppPartRenderers().renderMarkdown(props),
  renderStreamingText: (text) => <AnimatedText text={text} />,
  renderImage: (props) => getAppPartRenderers().renderImage(props),
  renderFilePreview: (props) => getAppPartRenderers().renderFilePreview(props),
  useSmoothStreaming,
  useAgent: useTranscriptAgent,
  renderAgentIcon: (agent) => getAppPartRenderers().renderAgentIcon(agent),
  renderContentParts: (props) => getAppContentParts()(props),
  renderAgentAvatar: (agent) => renderAgentAvatar(agent, { size: 'icon', showBorder: false }),
  useFontSize: () => useAtomValue(fontSizeAtom),
  useShowThinking: () => useAtomValue(showThinkingAtom),
  useAutoExpandTools: () => useRecoilValue<boolean>(store.autoExpandTools),
  useLaTeXParsing: () => useRecoilValue<boolean>(store.LaTeXParsing),
  useChatDirection: () => useAtomValue(chatDirectionAtom),
  useUserTextPreferences: useAppUserTextPreferences,
  /* The atom rather than the auth context: AuthContextProvider mirrors the user into it, and the
   * public share route mounts outside that provider. */
  useUser: () => useRecoilValue(store.user),
  useFileMap: () => useFileMapContext(),
  useToast: () => useToastContext().showToast,
  useSandboxStarting: (toolCallId) => useAtomValue(sandboxStartingByToolCallId(toolCallId)),
  usePtcTrace: (messageId, toolCallId) =>
    useAtomValue(
      ptcTraceByToolCallId(toolCallId && messageId ? ptcTraceKey(messageId, toolCallId) : ''),
    ),
  useToolArtifactClaim: useAppToolArtifactClaim,
  useArtifactPanel: useAppArtifactPanel,
  useExhibitPanel: useAppExhibitPanel,
  usePendingSteers: (conversationId) => useAtomValue(pendingSteersByConvoId(conversationId)),
  useSteerEscalating: (conversationId) => useAtomValue(escalatingSteerFamily(conversationId)),
  usePaneConversationId: (index) => useRecoilValue(store.conversationIdByIndex(index)),
  useLiveAppliedSteer: useAppLiveAppliedSteer,
  useMessagesEditing: useAppMessagesEditing,
  useMessagesAsk: () => useOptionalMessagesOperations().ask,
  useShare: () => {
    const { isSharedConvo, shareId } = useShareContext();
    return useMemo(() => ({ isSharedConvo, shareId }), [isSharedConvo, shareId]);
  },
  useLoadedSkill,
  useToolCallChrome: useAppToolCallChrome,
  renderCodeBlock: (props) => getAppMarkdownSlots()?.renderCodeBlock(props) ?? null,
  renderMermaid: (props) => getAppMarkdownSlots()?.renderMermaid(props) ?? null,
  renderFileLink: (props) => getAppMarkdownSlots()?.renderFileLink(props) ?? null,
  useFileDownload: useAppFileDownload,
  onBoundaryError: (boundary, error) => reportBoundaryError(boundary, error),
  markdownExtensions: getAppMarkdownExtensions,
  useToolCallPart: useToolCallPartQuery,
  useErrorEnvironment: useAppErrorEnvironment,
  useAgentBuilderAccess: useAppAgentBuilderAccess,
  useBalanceDisplay,
  renderSetKeyDialog: (props) => getAppErrorSlots()?.renderSetKeyDialog(props) ?? null,
  renderErrorActions: (props) => getAppErrorSlots()?.renderErrorActions(props) ?? null,
  useApprovalResumeHost: () => getAppApprovalHooks().useApprovalResumeHost(),
  useAskAnswerMode: (conversationId) => getAppApprovalHooks().useAskAnswerMode(conversationId),
};

setDefaultMessagePartsHost(appMessagePartsHost);

export { MessagePartsHostProvider, useMessagePartsHost } from '@librechat/chat/react';
