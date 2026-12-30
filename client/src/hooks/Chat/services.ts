import { useRef, useEffect } from 'react';
import { useStore } from 'jotai';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { collectReachableAgents } from '@librechat/chat';
import { useLocalize, useToastContext } from '@librechat/client';
import { launchedConversationFamily } from '@librechat/chat/react';
import {
  QueryKeys,
  PermissionBits,
  DynamicQueryKeys,
  isEphemeralAgentId,
  isForcedTemporaryRetention,
} from 'librechat-data-provider';
import type {
  Agent,
  TEndpointsConfig,
  TCodeEnvironmentStatusResponse,
} from 'librechat-data-provider';
import type { ChatTurnsParams, TurnServices } from '@librechat/chat/react';
import type { QueryClient } from '@tanstack/react-query';
import type { TurnCodeInputs } from '@librechat/chat';
import type { AgentListCache } from '~/data-provider';
import {
  logger,
  mapAgents,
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
import { getAgentListQueryData } from '~/data-provider';
import useUserKey from '~/hooks/Input/useUserKey';
import { isTargetReady } from './ask/guards';

const VIEW_AGENTS_KEY = [QueryKeys.agents, { requiredPermission: PermissionBits.VIEW }] as const;

/** Reads settled agent, catalog and status queries over the last render so sends never lag the
 *  composer when a child renders newer cache state before this provider rerenders. */
function readLiveCodeInputs(
  queryClient: QueryClient,
  { workspace, approval, latest }: TurnCodeInputs,
): TurnCodeInputs {
  const listState = queryClient.getQueryState<AgentListCache>(VIEW_AGENTS_KEY);
  const list = listState?.data ? getAgentListQueryData(queryClient, VIEW_AGENTS_KEY) : undefined;
  const agentsMap = list ? mapAgents(list.data) : workspace.agentsMap;
  const catalogPending =
    workspace.catalogPending && listState != null
      ? listState.status !== 'error' &&
        ((listState.status === 'loading' &&
          listState.dataUpdateCount + listState.errorUpdateCount === 0) ||
          list?.has_more === true)
      : workspace.catalogPending;
  const readAgent = (id?: string | null, fallback?: Agent) => {
    if (!id || isEphemeralAgentId(id)) return fallback;
    const detail = queryClient.getQueryData<Agent>([QueryKeys.agent, id]);
    const listed = agentsMap?.[id];
    return detail && listed ? { ...listed, ...detail } : (detail ?? listed ?? fallback);
  };
  const primaryAgent = readAgent(workspace.conversation?.agent_id, workspace.primaryAgent);
  const addedAgent = readAgent(workspace.addedConversation?.agent_id, workspace.addedAgent);
  let statuses = workspace.statuses;
  for (const id of new Set([
    ...Object.keys(workspace.statuses),
    ...(workspace.statefulCodeSessions?.environments?.map((e) => e.id) ?? []),
  ])) {
    const state = queryClient.getQueryState<TCodeEnvironmentStatusResponse>(
      DynamicQueryKeys.codeEnvironmentStatus(id),
    );
    if (!state) continue;
    if (statuses === workspace.statuses) statuses = { ...workspace.statuses };
    statuses[id] = {
      data: state.data,
      isLoading: state.status === 'loading',
      isError: state.status === 'error',
      isFetched: state.dataUpdateCount + state.errorUpdateCount > 0,
    };
  }
  const agentsChanged =
    agentsMap !== workspace.agentsMap ||
    primaryAgent !== workspace.primaryAgent ||
    addedAgent !== workspace.addedAgent;
  if (
    !agentsChanged &&
    catalogPending === workspace.catalogPending &&
    statuses === workspace.statuses
  ) {
    return { workspace, approval, latest };
  }
  return {
    workspace: { ...workspace, agentsMap, catalogPending, primaryAgent, addedAgent, statuses },
    approval: agentsChanged
      ? {
          ...approval,
          reachable: collectReachableAgents(
            [primaryAgent, addedAgent],
            agentsMap,
            [workspace.conversation?.agent_id, workspace.addedConversation?.agent_id],
            workspace.capabilities,
          ),
        }
      : approval,
    latest,
  };
}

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
    readCodeInputs: () =>
      readLiveCodeInputs(queryClient, {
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
    discardFiles,
    releaseFiles: (fileIds) => markPasteSubmitted(...fileIds),
    clearFilesToDelete: () => setFilesToDelete({}),
  };
}
