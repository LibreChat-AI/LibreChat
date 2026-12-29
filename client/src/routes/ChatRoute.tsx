import { useCallback, useEffect, useMemo, useState, useLayoutEffect } from 'react';
import { useToastContext } from '@librechat/client';
import { useQueryClient } from '@tanstack/react-query';
import { useAtom, useAtomValue, useStore } from 'jotai';
import { useRecoilCallback, useRecoilValue } from 'recoil';
import {
  useParams,
  useLocation,
  NavigationType,
  useSearchParams,
  useNavigationType,
} from 'react-router-dom';
import {
  heldSendFamily,
  submissionByIndex,
  isSubmittingFamily,
  getReasoningStateKey,
} from '@librechat/chat/react';
import {
  Constants,
  QueryKeys,
  EModelEndpoint,
  isAgentsEndpoint,
  isEphemeralAgentId,
  isForcedTemporaryRetention,
} from 'librechat-data-provider';
import type { TPreset, TMessage, TAgentsMap, TSubmission } from 'librechat-data-provider';
import {
  defaultSpecAwaitsAgents,
  mergeQuerySettingsWithSpec,
  getPinnedNewChatPreset,
  processValidSettings,
  getDefaultModelSpec,
  getModelSpecPreset,
  getLocalStorageItems,
  hasModelSelection,
  resolveAgentSpec,
  isNotFoundError,
  isTemporaryConversation,
  logger,
  clearMessagesCache,
} from '~/utils';
import {
  usePrefetchConversationMessages,
  useGetConvoIdQuery,
  useGetStartupConfig,
  useGetEndpointsQuery,
  useGetAgentByIdQuery,
  useGetPresetsQuery,
  useProjectQuery,
} from '~/data-provider';
import {
  useNewConvo,
  useLocalize,
  useChatRoles,
  useAppStartup,
  useIdChangeEffect,
  useProjectsAccess,
} from '~/hooks';
import { getCachedVisibleAgentMap, isUnavailableAgentError } from '~/hooks/Agents/specs';
import { hasRetiredSavedSpec, removeConvoFromAllQueries } from '~/utils/convos';
import { EDITOR_PARAMS } from '~/components/Workspace/Editor/params';
import useChatTitle from '~/hooks/Conversations/useChatTitle';
import { rememberedModel } from '~/utils/buildDefaultConvo';
import { applyDraftApproval } from '~/utils/draftApproval';
import useResetNewConvo from '~/hooks/useResetNewConvo';
import useMissingHistory from './useMissingHistory';
import { ToolCallsMapProvider } from '~/Providers';
import ChatView from '~/components/Chat/ChatView';
import Pending from '~/components/Chat/Pending';
import { NotificationSeverity } from '~/common';
import useAuthRedirect from './useAuthRedirect';
import temporaryStore from '~/store/temporary';
import store from '~/store';

const isValidChatProjectId = (projectId: string | null): projectId is string =>
  projectId != null && /^[a-f\d]{24}$/i.test(projectId);

export default function ChatRoute() {
  const startupQuery = useGetStartupConfig();
  const startupConfig = startupQuery.data;
  const { isAuthenticated, user } = useAuthRedirect();
  const roles = useChatRoles();
  const queryClient = useQueryClient();
  const jotaiStore = useStore();

  const defaultTemporaryChat = useRecoilValue(temporaryStore.defaultTemporaryChat);
  const setIsTemporary = useRecoilCallback(
    ({ set }) =>
      (value: boolean) => {
        set(temporaryStore.isTemporary, value);
      },
    [],
  );
  const index = 0;
  const [searchParams, setSearchParams] = useSearchParams();
  const { conversationId = '' } = useParams();
  const { key, state: locationState } = useLocation();
  const navigationType = useNavigationType();
  const projectIdParam = searchParams.get('projectId');
  const projectsAccess = useProjectsAccess();
  /** A role without Chat Projects starts every chat outside one, whatever the link says. */
  const projectsOff = projectsAccess.loaded && !projectsAccess.canUse;
  const chatProjectId =
    !projectsOff && isValidChatProjectId(projectIdParam) ? projectIdParam : null;
  useIdChangeEffect(conversationId);
  usePrefetchConversationMessages(conversationId, isAuthenticated);
  const { hasSetConversation, conversation, setConversation } =
    store.useCreateConversationAtom(index);
  const [submission, setSubmission] = useAtom(submissionByIndex(index));
  const isSubmitting = useAtomValue(isSubmittingFamily(index));
  const started = submission != null && Object.keys(submission).length > 0;
  /** History navigation changes the route without running the sidebar's conversation setter.
   * Only a route change may request reconciliation: a newly submitted conversation can acquire
   * its server id before the URL catches up, and must not be reset to a new chat. Back and
   * Forward count even when the id stays `new`: a first turn renames its entry past the router,
   * so returning to the new chat it was sent from moves between two `new` entries. That turn
   * belongs to the entry it was sent from even before its run names the conversation. */
  const holds =
    conversation?.conversationId === conversationId &&
    (conversationId !== Constants.NEW_CONVO || !started);
  const [routeState, setRouteState] = useState({
    key,
    conversationId,
    pending: (conversationId !== Constants.NEW_CONVO || conversation != null) && !holds,
    /** Retry was pressed for this route and its chat is not here yet. */
    retried: false,
  });
  if (routeState.conversationId !== conversationId || routeState.key !== key) {
    const moved =
      routeState.conversationId !== conversationId || navigationType === NavigationType.Pop;
    setRouteState({
      key,
      conversationId,
      pending: moved ? !holds : routeState.pending,
      retried: !moved && routeState.retried,
    });
  } else if ((routeState.pending || routeState.retried) && holds) {
    setRouteState({ key, conversationId, pending: false, retried: false });
  }
  /** The reset below is a passive effect, which a history transition commits late, and until it
   * runs the departed turn's stream keeps writing into the new-chat cache that reset clears.
   * Dropping the submission here closes that stream within this commit. */
  useLayoutEffect(() => {
    if (routeState.pending && started && conversationId === Constants.NEW_CONVO) {
      setSubmission({} as TSubmission);
    }
  }, [routeState.pending, started, conversationId, setSubmission]);
  useAppStartup({ startupConfig, user });
  useChatTitle({ conversationId, conversation, appTitle: startupConfig?.appTitle });
  const { newConversation } = useNewConvo();
  const missingHistory = useMissingHistory(
    conversationId,
    isAuthenticated &&
      !!conversationId &&
      conversationId !== Constants.NEW_CONVO &&
      holds &&
      !started,
  );
  const { showToast } = useToastContext();
  const localize = useLocalize();
  const projectQuery = useProjectQuery(chatProjectId, {
    enabled: isAuthenticated && Boolean(chatProjectId),
    retry: false,
    staleTime: 30000,
    cacheTime: 300000,
  });
  /**
   * The scoped project is *confirmed gone* — a not-found/not-owned (404) response,
   * or a success that resolved to a different/empty project. Transient failures
   * (500, network, auth refresh race) are deliberately excluded: this query runs with
   * `retry: false`, so treating any error as "gone" would unscope a valid project on
   * a single blip.
   */
  const projectNotFound =
    projectQuery.isError && !projectQuery.isFetching && isNotFoundError(projectQuery.error);
  /**
   * Trust the scope when the project resolves to itself, and keep showing it through
   * transient errors via React Query's retained data — but never for a project that
   * is confirmed gone (otherwise the deleted project's chip lingers).
   */
  const verifiedChatProjectId =
    !projectNotFound && projectQuery.data?._id === chatProjectId ? chatProjectId : null;
  const projectTemplate = useMemo(
    () => (verifiedChatProjectId ? { chatProjectId: verifiedChatProjectId } : {}),
    [verifiedChatProjectId],
  );

  /**
   * The scoped project is gone even though the URL still carries `?projectId`. Drop
   * the param so the new-chat landing reverts to an unscoped chat — otherwise the
   * stale chip lingers and sends target a dead project.
   */
  const projectScopeMissing =
    conversationId === Constants.NEW_CONVO &&
    ((projectsOff && projectIdParam != null) ||
      (Boolean(chatProjectId) &&
        (projectNotFound || (projectQuery.isSuccess && projectQuery.data?._id !== chatProjectId))));

  /** A new chat with a turn on screen is not a blank draft: starting it over would discard what
   * the person typed and attached, so a change in what is known about its project never does. */
  const holdsTurn = useCallback(
    () =>
      Boolean(
        queryClient.getQueryData<TMessage[]>([QueryKeys.messages, Constants.NEW_CONVO])?.length ||
          jotaiStore.get(heldSendFamily(getReasoningStateKey(Constants.NEW_CONVO, index))),
      ),
    [queryClient, jotaiStore, index],
  );

  /** Opening `/c/new` asks for a new chat, so a turn kept from earlier does not come with it. It
   * stays through Back and Forward, the route's own address rewrites, which replace the entry, a
   * switch of model, preset or agent, and a window opened over the chat. */
  const resetNewConvo = useResetNewConvo();
  const opened =
    conversationId === Constants.NEW_CONVO &&
    navigationType === NavigationType.Push &&
    !locationState?.inPlace &&
    !EDITOR_PARAMS.some((param) => searchParams.has(param));
  useLayoutEffect(() => {
    if (opened && !isSubmitting && holdsTurn()) {
      resetNewConvo();
    }
    // Only a new history entry opens a chat; later changes to the same entry do not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  useEffect(() => {
    if (!projectScopeMissing) {
      return;
    }
    if (holdsTurn()) {
      setConversation((current) =>
        current?.chatProjectId === projectIdParam ? { ...current, chatProjectId: null } : current,
      );
    }
    setSearchParams(
      (params) => {
        const next = new URLSearchParams(params);
        next.delete('projectId');
        return next;
      },
      { replace: true, state: locationState },
    );
  }, [
    projectScopeMissing,
    projectIdParam,
    holdsTurn,
    setConversation,
    setSearchParams,
    locationState,
  ]);

  /** While a turn is on screen the chat holds its project and the address follows it, so a
   * history step or a deleted project never sends it anywhere other than what shows. */
  useEffect(() => {
    const isDraft =
      conversationId === Constants.NEW_CONVO &&
      conversation?.conversationId === Constants.NEW_CONVO;
    const held = conversation?.chatProjectId ?? null;
    if (!isDraft || isSubmitting || held === projectIdParam || !holdsTurn()) {
      return;
    }
    setSearchParams(
      (params) => {
        const next = new URLSearchParams(params);
        if (held == null) {
          next.delete('projectId');
        } else {
          next.set('projectId', held);
        }
        return next;
      },
      { replace: true, state: locationState },
    );
  }, [
    locationState,
    conversationId,
    conversation?.conversationId,
    conversation?.chatProjectId,
    isSubmitting,
    projectIdParam,
    holdsTurn,
    setSearchParams,
  ]);

  const initialConvoQuery = useGetConvoIdQuery(conversationId, {
    enabled:
      isAuthenticated &&
      conversationId !== Constants.NEW_CONVO &&
      (!hasSetConversation.current || routeState.pending),
  });
  const endpointsQuery = useGetEndpointsQuery({ enabled: isAuthenticated });
  // Capture stored intent once per route/account, before startup writes defaults.
  const storedSelection = useMemo(
    () => getLocalStorageItems().lastConversationSetup,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [conversationId, user?.id],
  );
  const awaitsStoredAgent = defaultSpecAwaitsAgents(startupConfig, endpointsQuery.data);
  const storedAgentQuery = useGetAgentByIdQuery(storedSelection?.agent_id, {
    enabled: isAuthenticated && awaitsStoredAgent,
  });
  const storedAgentGone = storedAgentQuery.isError && isNotFoundError(storedAgentQuery.error);
  const agentsMap = useMemo<TAgentsMap | undefined>(() => {
    if (storedAgentQuery.data) return { [storedAgentQuery.data.id]: storedAgentQuery.data };
    return storedAgentGone ? {} : undefined;
  }, [storedAgentQuery.data, storedAgentGone]);
  /** Presets can only be pinned where the header shows the presets menu. Start the query
   * while startupConfig is still loading so cold loads do not pay a serial round trip. */
  const pinsEnabled =
    startupConfig?.interface?.presets === true && startupConfig.interface.modelSelect === true;
  const presetsQuery = useGetPresetsQuery({
    enabled: isAuthenticated && (startupConfig == null || pinsEnabled),
  });
  const rawPinnedPreset = pinsEnabled
    ? presetsQuery.data?.find((preset) => preset.defaultPreset === true)
    : undefined;
  const pinnedAgentId =
    rawPinnedPreset?.presetId &&
    isAgentsEndpoint(rawPinnedPreset.endpoint ?? '') &&
    rawPinnedPreset.agent_id &&
    !isEphemeralAgentId(rawPinnedPreset.agent_id)
      ? rawPinnedPreset.agent_id
      : undefined;
  const pinnedAgentQuery = useGetAgentByIdQuery(pinnedAgentId, {
    enabled: isAuthenticated && pinsEnabled && Boolean(pinnedAgentId),
  });
  const pinnedAgentUnavailable =
    pinnedAgentQuery.isError && isUnavailableAgentError(pinnedAgentQuery.error);

  const isTemporaryChat = isTemporaryConversation(conversation);
  const forceTemporaryChat = isForcedTemporaryRetention(startupConfig?.interface?.retentionMode);

  useEffect(() => {
    if (conversationId === Constants.NEW_CONVO) {
      setIsTemporary(forceTemporaryChat || defaultTemporaryChat);
    } else if (forceTemporaryChat || isTemporaryChat) {
      setIsTemporary(true);
    } else {
      setIsTemporary(false);
    }
  }, [conversationId, isTemporaryChat, setIsTemporary, defaultTemporaryChat, forceTemporaryChat]);

  /** This effect is mainly for the first conversation state change on first load of the page.
   *  Adjusting this may have unintended consequences on the conversation state.
   */
  useEffect(() => {
    const isNewConvo = conversationId === Constants.NEW_CONVO;
    const isDraftNewConvo = conversation?.conversationId === Constants.NEW_CONVO;
    const draftProjectMismatch = verifiedChatProjectId
      ? conversation?.chatProjectId !== verifiedChatProjectId
      : conversation?.chatProjectId != null;
    const keepsTurn = holdsTurn();
    const newConvoNeedsInit =
      isNewConvo && (!conversation || (isDraftNewConvo && draftProjectMismatch && !keepsTurn));
    const shouldSetConvo =
      (startupConfig &&
        // So hasAgentAccess has a definitive value in useNewConvo
        roles.loaded &&
        (!hasSetConversation.current ||
          newConvoNeedsInit ||
          routeState.pending ||
          missingHistory.confirmedMissing)) ??
      false;
    // Configuration and permissions resolve independently of discovery.
    if (!shouldSetConvo) {
      return;
    }

    if (isNewConvo && chatProjectId && projectQuery.isLoading) {
      return;
    }

    const queryParams: Record<string, string> = {};
    searchParams.forEach((value, key) => {
      if (
        key !== 'prompt' &&
        key !== 'q' &&
        key !== 'submit' &&
        key !== 'projectId' &&
        key !== 'mcp'
      ) {
        queryParams[key] = value;
      }
    });
    const querySettings = processValidSettings(queryParams);

    const verifiedMissingHistory = missingHistory.isConfirmedMissing();
    if (verifiedMissingHistory && chatProjectId && projectQuery.isLoading) {
      return;
    }
    const notFoundConvo =
      Boolean(conversationId) &&
      !isNewConvo &&
      (verifiedMissingHistory ||
        (initialConvoQuery.isError && isNotFoundError(initialConvoQuery.error)));

    if (
      awaitsStoredAgent &&
      !storedAgentQuery.isFetched &&
      (notFoundConvo || (isNewConvo && !hasModelSelection(querySettings)))
    ) {
      return;
    }

    /** A bare new chat (or not-found fallback) starts from the user's pinned preset before any
     * spec default, so it waits for the presets list; a URL naming its own settings never does. */
    const bareSettings = Object.keys(querySettings).length === 0;
    const bareNewConvo = isNewConvo && bareSettings;
    const presetsPending =
      presetsQuery.data == null && !presetsQuery.isFetched && !presetsQuery.isError;
    const pinnedAgentPending =
      Boolean(pinnedAgentId) &&
      pinnedAgentQuery.data == null &&
      !pinnedAgentQuery.isFetched &&
      !pinnedAgentQuery.isError;
    if (
      (bareNewConvo || (notFoundConvo && bareSettings)) &&
      pinsEnabled &&
      (presetsPending || pinnedAgentPending)
    ) {
      return;
    }
    const pinnedAgentsMap: TAgentsMap | undefined = (() => {
      if (!pinnedAgentId) {
        return undefined;
      }
      if (pinnedAgentUnavailable) {
        return {};
      }
      const cached = getCachedVisibleAgentMap(queryClient, pinnedAgentId);
      if (cached != null) {
        return cached;
      }
      if (pinnedAgentQuery.data) {
        return { [pinnedAgentQuery.data.id]: pinnedAgentQuery.data };
      }
      return undefined;
    })();
    const pinnedPreset =
      pinsEnabled && bareSettings
        ? getPinnedNewChatPreset(rawPinnedPreset, startupConfig, pinnedAgentsMap)
        : undefined;
    const newConvoPinnedPreset = isNewConvo ? pinnedPreset : undefined;

    const getNewConvoPreset = () => {
      if (newConvoPinnedPreset) {
        return newConvoPinnedPreset;
      }
      /** A spec named in the URL is an explicit selection: it must resolve to its own
       * full preset, or stale last-selection state (endpoint/agent) fills the gaps.
       * Names absent from the client config (e.g. `showInMenu: false`) stay in the
       * query settings untouched, since they remain resolvable server-side by name. */
      const urlSpec = querySettings.spec
        ? startupConfig?.modelSpecs?.list?.find((spec) => spec.name === querySettings.spec)
        : undefined;
      const agentSpec =
        !searchParams.has('spec') &&
        querySettings.spec == null &&
        isAgentsEndpoint(querySettings.endpoint)
          ? resolveAgentSpec(startupConfig?.modelSpecs, querySettings.agent_id)
          : undefined;
      if (agentSpec) {
        return getModelSpecPreset(agentSpec);
      }

      const result = urlSpec
        ? undefined
        : getDefaultModelSpec(startupConfig, endpointsQuery.data, agentsMap);
      const spec = urlSpec ?? result?.default ?? result?.last ?? result?.softDefault;
      const specPreset = spec ? getModelSpecPreset(spec) : undefined;

      if (Object.keys(querySettings).length > 0) {
        return mergeQuerySettingsWithSpec(specPreset, querySettings);
      }
      if (specPreset) {
        return specPreset;
      }
      if (
        storedSelection?.endpoint &&
        storedSelection.model &&
        !storedSelection.spec &&
        endpointsQuery.data?.[storedSelection.endpoint]?.type === EModelEndpoint.custom
      ) {
        return { ...storedSelection, model: undefined, [rememberedModel]: storedSelection.model };
      }
      return storedSelection;
    };

    if (isNewConvo && endpointsQuery.data) {
      const preset = getNewConvoPreset();

      logger.log('conversation', 'ChatRoute, new convo effect', conversation);
      clearMessagesCache(queryClient, conversation?.conversationId);
      newConversation({
        keepComposerState: true,
        template: projectTemplate,
        ...(preset ? { preset } : {}),
        ...(newConvoPinnedPreset ? { disableParams: true } : {}),
      });

      hasSetConversation.current = true;
    } else if (!verifiedMissingHistory && initialConvoQuery.data && endpointsQuery.data) {
      // Warm history can project the current pick, but cached fields cannot acknowledge it.
      const record = applyDraftApproval(queryClient, initialConvoQuery.data);
      const unresolvedTarget =
        'targetResolutionFailed' in record &&
        record.targetResolutionFailed === true &&
        !!record.endpoint &&
        !!record.spec;
      logger.log('conversation', 'ChatRoute initialConvoQuery', record);
      newConversation({
        template: record,
        /* this is necessary to load all existing settings */
        preset: record as TPreset,
        buildDefault: !unresolvedTarget && !hasRetiredSavedSpec(record, endpointsQuery.data),
        keepComposerState: true,
      });
      hasSetConversation.current = true;
    } else if (notFoundConvo && endpointsQuery.data) {
      const result = getDefaultModelSpec(startupConfig, endpointsQuery.data, agentsMap);
      const spec = result?.default ?? result?.last ?? result?.softDefault;
      showToast({
        message: localize('com_ui_conversation_not_found'),
        severity: NotificationSeverity.WARNING,
      });
      logger.log(
        'conversation',
        'ChatRoute initialConvoQuery isNotFoundError',
        initialConvoQuery.error,
      );
      const fallbackPreset = pinnedPreset ?? (spec ? getModelSpecPreset(spec) : undefined);
      if (verifiedMissingHistory) {
        removeConvoFromAllQueries(queryClient, conversationId);
      }
      newConversation({
        keepComposerState: true,
        ...(verifiedMissingHistory && {
          replaceNavigation: true,
          ...(verifiedChatProjectId && { template: { chatProjectId: verifiedChatProjectId } }),
        }),
        ...(fallbackPreset ? { preset: fallbackPreset } : {}),
        ...(pinnedPreset ? { disableParams: true } : {}),
      });
      hasSetConversation.current = true;
    }
    /* Creates infinite render if all dependencies included due to newConversation invocations exceeding call stack before hasSetConversation.current becomes truthy */
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    conversationId,
    routeState.pending,
    roles.loaded,
    agentsMap,
    storedAgentQuery.data,
    storedAgentQuery.isFetched,
    storedAgentQuery.isError,
    awaitsStoredAgent,
    pinsEnabled,
    presetsQuery.data,
    presetsQuery.isFetched,
    presetsQuery.isError,
    pinnedAgentId,
    pinnedAgentUnavailable,
    pinnedAgentQuery.data,
    pinnedAgentQuery.isFetched,
    pinnedAgentQuery.isError,
    startupConfig,
    initialConvoQuery.data,
    initialConvoQuery.isError,
    missingHistory.confirmedMissing,
    verifiedChatProjectId,
    endpointsQuery.data,
    chatProjectId,
    projectQuery.data?._id,
    projectQuery.isLoading,
    projectTemplate,
    queryClient,
    conversation?.chatProjectId,
    conversation?.conversationId,
  ]);

  if (!isAuthenticated) {
    return null;
  }

  // if not a conversation
  if (conversation?.conversationId === Constants.SEARCH) {
    return null;
  }
  // if conversationId is null
  if (!conversationId) {
    return null;
  }

  const routeFailure =
    (initialConvoQuery.isError && !initialConvoQuery.isFetching) ||
    startupQuery.isError ||
    endpointsQuery.isError ||
    roles.failed;
  const startFailed = conversation == null && roles.failed;
  const historyBlocked = missingHistory.failed || missingHistory.retrying;
  const waiting = routeState.pending || routeState.retried || startFailed || historyBlocked;
  const retryRoute = () => {
    if (missingHistory.failed) missingHistory.retry();
    if (!routeFailure) return;
    setRouteState({ ...routeState, retried: true });
    if (initialConvoQuery.isError) void initialConvoQuery.refetch();
    if (startupQuery.isError) void startupQuery.refetch();
    if (endpointsQuery.isError) void endpointsQuery.refetch();
    if (roles.failed) roles.retry();
  };

  return (
    <ToolCallsMapProvider conversationId={conversation?.conversationId ?? ''}>
      {waiting && (
        <Pending
          failed={routeFailure || missingHistory.failed}
          retrying={routeState.retried || missingHistory.retrying}
          onRetry={retryRoute}
        />
      )}
      <div hidden={waiting} className={waiting ? 'hidden' : 'contents'}>
        <ChatView
          index={index}
          project={verifiedChatProjectId ? projectQuery.data : undefined}
          routePending={routeState.pending || conversation == null}
          historyReady={
            conversationId === Constants.NEW_CONVO ||
            conversation?.conversationId === conversationId ||
            initialConvoQuery.data != null
          }
        />
      </div>
    </ToolCallsMapProvider>
  );
}
