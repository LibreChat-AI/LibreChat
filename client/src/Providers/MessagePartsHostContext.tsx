import { useCallback, useContext, useMemo } from 'react';
import { useToastContext } from '@librechat/client';
import { AnimatedText } from '@librechat/chat/components';
import { useAtomValue, useSetAtom, useStore } from 'jotai';
import { dataService, normalizeServerName } from 'librechat-data-provider';
import { setDefaultMessagePartsHost, pendingSteersByConvoId } from '@librechat/chat/react';
import { useRecoilCallback, useRecoilValue, useResetRecoilState, useSetRecoilState } from 'recoil';
import {
  liveAppliedSteerFamily,
  liveAppliedSteerIdsAtom,
  escalatingSteerFamily,
} from '@librechat/chat/react';
import type {
  ExhibitPanel,
  ToolCallChrome,
  ArtifactWriting,
  LibraryArtifact,
} from '@librechat/chat/react';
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
  useShareContext,
  useMessageContext,
  useFileMapContext,
  useMessagesOperations,
  useMessagesConversation,
  useOptionalMessagesOperations,
  useOptionalMessagesConversation,
} from '~/Providers';
import {
  getAppErrorSlots,
  getAppContentParts,
  getAppMarkdownSlots,
  getAppApprovalHooks,
  getAppPartRenderers,
  getAppMarkdownExtensions,
} from '~/components/Chat/Messages/Content/Parts/slots';
import {
  draftAtom,
  savedAtom,
  exhibitAtom,
  openExhibitAtom,
  followExhibitAtom,
  settleExhibitAtom,
  ExhibitSlotContext,
  ReaderPanelContext,
} from '~/components/Exhibit/state';
import {
  useAppErrorEnvironment,
  useAppAgentBuilderAccess,
} from '~/components/Messages/Content/Error/host';
import { getToolCallAttachments } from '~/components/Chat/Messages/Content/toolCallAttachment';
import { artifactsUndocked, useAppToolArtifactClaim } from '~/components/Artifacts/state';
import { useMCPIconMap, useMCPServerNames, useMCPTitleMap } from '~/hooks/MCP';
import { reviewAtom, reviewOpenAtom } from '~/components/Chat/Work/state';
import useOffer, { useIsPanelFree } from '~/components/Exhibit/useOffer';
import { useToolCallPartQuery } from '~/data-provider/Messages/queries';
import useSmoothStreaming from '~/hooks/Messages/useSmoothStreaming';
import { ptcTraceByToolCallId, ptcTraceKey } from '~/hooks/SSE/ptc';
import useTranscriptAgent from '~/hooks/Agents/useTranscriptAgent';
import { sandboxStartingByToolCallId } from '~/hooks/SSE/sandbox';
import { useFileDownload } from '~/data-provider/Files/queries';
import useLoadedSkill from '~/hooks/Skills/useLoadedSkill';
import useBalanceDisplay from '~/hooks/useBalanceDisplay';
import { chatDirectionAtom } from '~/store/chatDirection';
import useImageArea from '~/hooks/Messages/useImageArea';
import { showThinkingAtom } from '~/store/showThinking';
import useSkillUndo from '~/hooks/Skills/useSkillUndo';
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
  const setReview = useSetAtom(reviewAtom);
  const isReviewing = useAtomValue(reviewOpenAtom);
  const isUndocked = useAtomValue(artifactsUndocked);
  const jotaiStore = useStore();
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
    (id: string, asked = false) => {
      if (asked && !jotaiStore.get(artifactsUndocked)) setReview(null);
      setCurrentArtifactId(id);
      setVisible(true);
    },
    [jotaiStore, setReview, setCurrentArtifactId, setVisible],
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
  return {
    currentArtifactId: isReviewing && !isUndocked ? null : currentArtifactId,
    registered,
    register,
    open,
    close,
    consumeJustResolved,
  };
}

/** Only a chat has a place for the panel. A shared chat brings a window of its own. */
function useAppExhibitPanel(): ExhibitPanel | null {
  const hasSlot = useContext(ExhibitSlotContext);
  const reader = useContext(ReaderPanelContext);
  const exhibit = useAtomValue(exhibitAtom);
  const isReviewing = useAtomValue(reviewOpenAtom);
  const isCovered = useAtomValue(draftAtom) !== null || isReviewing;
  const { messageId } = useMessageContext();
  const saved = useAtomValue(savedAtom)[messageId];
  const show = useSetAtom(openExhibitAtom);
  const setReview = useSetAtom(reviewAtom);
  const write = useSetAtom(followExhibitAtom);
  const settle = useSetAtom(settleExhibitAtom);
  const open = useCallback(
    (artifact: LibraryArtifact) => {
      setReview(null);
      show(artifact);
    },
    [setReview, show],
  );
  const close = useCallback(() => show(null), [show]);
  const isFree = useIsPanelFree();
  const offer = useOffer();
  const follow = useCallback(
    (writing: ArtifactWriting) => write(writing, isFree()),
    [write, isFree],
  );
  const current = isCovered ? null : exhibit;
  return useMemo(
    () => (hasSlot ? { current, saved, open, close, offer, follow, settle } : reader),
    [hasSlot, reader, current, saved, open, close, offer, follow, settle],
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
  const mcpTitleMap = useMCPTitleMap();
  return useMemo(
    () => ({
      localize: (key, values) => localize(key as TranslationKeys, values as TOptions | undefined),
      mcpServerNames,
      mcpIconUrl: (serverName: string) => mcpIconMap.get(serverName),
      mcpServerTitle: (serverName: string) =>
        mcpTitleMap.get(serverName) ?? mcpTitleMap.get(normalizeServerName(serverName)),
      bindMCPOAuth,
      bindActionOAuth,
      openUrl: openInNewTab,
      logError: logToolCallError,
      renderAttachments: (attachments) => getToolCallAttachments()(attachments),
    }),
    [localize, mcpServerNames, mcpIconMap, mcpTitleMap],
  );
}

/** Fetches a file that a reply links to, the signed-in user's own or one of the chat's project, as a
 *  URL the browser can save. */
function useAppFileDownload(fileId: string): () => Promise<string | undefined> {
  const user = useRecoilValue(store.user);
  const projectId = useOptionalMessagesConversation().conversation?.chatProjectId;
  const { refetch } = useFileDownload(user?.id ?? '', fileId, { direct: false, projectId });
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
  useSkillUndo,
  useToolCallChrome: useAppToolCallChrome,
  renderCodeBlock: (props) => getAppMarkdownSlots()?.renderCodeBlock(props) ?? null,
  renderMermaid: (props) => getAppMarkdownSlots()?.renderMermaid(props) ?? null,
  renderVisual: (props) => getAppMarkdownSlots()?.renderVisual(props) ?? props.describe(false),
  renderFileLink: (props) => getAppMarkdownSlots()?.renderFileLink(props) ?? null,
  useFileDownload: useAppFileDownload,
  useImageArea,
  onBoundaryError: (boundary, error) => reportBoundaryError(boundary, error),
  markdownExtensions: getAppMarkdownExtensions,
  useToolCallPart: useToolCallPartQuery,
  useErrorEnvironment: useAppErrorEnvironment,
  useAgentBuilderAccess: useAppAgentBuilderAccess,
  useBalanceDisplay,
  renderSetKeyDialog: (props) => getAppErrorSlots()?.renderSetKeyDialog(props) ?? null,
  renderErrorActions: (props) => getAppErrorSlots()?.renderErrorActions(props) ?? null,
  useApprovalResumeHost: () => getAppApprovalHooks().useApprovalResumeHost(),
  renderFollowChoice: (props) => getAppApprovalHooks().renderFollowChoice(props),
  useAskAnswerMode: (conversationId) => getAppApprovalHooks().useAskAnswerMode(conversationId),
};

setDefaultMessagePartsHost(appMessagePartsHost);

export { MessagePartsHostProvider, useMessagePartsHost } from '@librechat/chat/react';
