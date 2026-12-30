import { useRef, useEffect } from 'react';
import { useStore } from 'jotai';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { codeWorkspaceBlockKey } from '@librechat/chat';
import { useLocalize, useToastContext } from '@librechat/client';
import { launchedConversationFamily } from '@librechat/chat/react';
import { Constants, QueryKeys, isForcedTemporaryRetention } from 'librechat-data-provider';
import type { ChatTurnsParams, TurnServices } from '@librechat/chat/react';
import type { TEndpointsConfig } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import {
  logger,
  requestChatFocus,
  markPasteSubmitted,
  bindComposerLaunch,
  getRouteChatProjectId,
  isTemporaryConversation,
} from '~/utils';
import useGetConversation from '~/hooks/Conversations/useGetConversation';
import useDiscardPastedFiles from '~/hooks/Files/useDiscardPastedFiles';
import { activePlayground } from '~/components/Chat/Playground/state';
import useCodeApprovalMode from '~/hooks/Agents/useCodeApprovalMode';
import useSetFilesToDelete from '~/hooks/Files/useSetFilesToDelete';
import { useAgentsMapContext } from '~/Providers/AgentsMapContext';
import { useChatSettings } from '~/Providers/ChatSettingsContext';
import useCodeWorkspace from '~/hooks/Agents/useCodeWorkspace';
import { cancelUploads } from '~/hooks/Files/useFileHandling';
import useUserKey from '~/hooks/Input/useUserKey';
import { isTargetReady } from './ask/guards';

/** The app's side of a pane's turns: its catalogs, router, composer files, code workspace and
 *  logger, for the package's `useTurns`. */
export default function useTurnServices({
  index,
  conversation,
}: Pick<ChatTurnsParams, 'index' | 'conversation'>): TurnServices {
  const navigate = useNavigate();
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const queryClient = useQueryClient();
  const discardFiles = useDiscardPastedFiles(index, conversation?.conversationId);
  const setFilesToDelete = useSetFilesToDelete();
  const agentsMap = useAgentsMapContext();
  const settings = useChatSettings();
  const { config, auth, getEphemeralAgent } = settings;
  /**
   * The conversation main chat is being compared with rides along with main chat's turns, from
   * either of its panes. A conversation in any other pane is on its own: that comparison's
   * readiness, workspace and approvals have no say in what it can send.
   */
  const ridesMainChat = index === 0 || index === 1;
  const addedConversation = ridesMainChat ? settings.addedConversation : null;
  /**
   * Whether main chat's turns are temporary is the page's setting, which the route keeps in step
   * with the conversation on screen. A conversation in any other pane is not that conversation,
   * so its turns are temporary when it is, or when the deployment makes every chat so.
   */
  const isTemporary = ridesMainChat
    ? settings.isTemporary
    : isTemporaryConversation(conversation) || isForcedTemporaryRetention(config.retentionMode);
  const { getExpiry } = useUserKey(conversation?.endpoint ?? '');
  const getConversation = useGetConversation(index);
  const codeWorkspaceState = useCodeWorkspace(conversation, addedConversation);
  const codeApprovalState = useCodeApprovalMode(
    conversation,
    addedConversation,
    codeWorkspaceState.mode,
  );

  /** A send reads the newest render's values, even through a `readCodeInputs` it captured from an
   *  earlier render. */
  const codeReaders = useRef({
    workspace: codeWorkspaceState.readInputs,
    approval: codeApprovalState.readInputs,
  });
  codeReaders.current = {
    workspace: codeWorkspaceState.readInputs,
    approval: codeApprovalState.readInputs,
  };

  const readiness = useRef({ config, addedConversation });
  readiness.current = { config, addedConversation };

  const store = useStore();
  /** The composer draft follows the conversation a submission launches; the package writes the
   *  launch just before it publishes the submission, and the subscription binds it inside that
   *  write. */
  useEffect(() => {
    const launched = launchedConversationFamily(index);
    return store.sub(launched, () => bindComposerLaunch(store.get(launched), index));
  }, [store, index]);

  return {
    logger,
    isTemporary,
    user: auth.user,
    modelSpecs: config.modelSpecs,
    getEndpointsConfig: () => queryClient.getQueryData<TEndpointsConfig>([QueryKeys.endpoints]),
    agentsMap,
    getEphemeralAgent,
    getUserKey: getExpiry,
    getRouteProjectId: getRouteChatProjectId,
    canSubmit: (submitted) => {
      const active = store.get(activePlayground);
      if (active && active === submitted?.conversationId) return false;
      const { config, addedConversation } = readiness.current;
      return (
        config.loaded !== false &&
        isTargetReady(queryClient, submitted) &&
        (addedConversation == null || isTargetReady(queryClient, addedConversation))
      );
    },
    readCodeInputs: () => ({
      workspace: codeReaders.current.workspace(),
      approval: codeReaders.current.approval(),
      latest: getConversation(),
    }),
    openNewChat: (path) => {
      requestChatFocus();
      navigate(path);
    },
    cancelUploads,
    notifyPasteTooLarge: () =>
      showToast({ message: localize('com_ui_pasted_text_exceeds_send_limit'), status: 'warning' }),
    notifyCodeWorkspaceUnavailable: (reason) => {
      const current = getConversation() ?? conversation;
      const inSession =
        index === 0 &&
        current?.conversationId != null &&
        current.conversationId !== Constants.NEW_CONVO &&
        codeReaders.current.workspace().startupConfig?.interface?.sessionRail !== false;
      showToast({
        id: 'code-workspace-unavailable',
        message: localize(codeWorkspaceBlockKey(reason, { inSession }) as TranslationKeys),
        status: 'warning',
      });
    },
    discardFiles,
    releaseFiles: (fileIds) => markPasteSubmitted(...fileIds),
    clearFilesToDelete: () => setFilesToDelete({}),
  };
}
