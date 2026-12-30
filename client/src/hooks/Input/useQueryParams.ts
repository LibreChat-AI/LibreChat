import { useEffect, useCallback, useRef, useState, useMemo } from 'react';
import isEqual from 'lodash/isEqual';
import { useRecoilValue } from 'recoil';
import { useLocation, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  QueryKeys,
  Constants,
  parseConvo,
  Permissions,
  EModelEndpoint,
  PermissionBits,
  PermissionTypes,
  isAgentsEndpoint,
  getEndpointField,
  isRetiredEndpoint,
  getDefaultParamsEndpoint,
} from 'librechat-data-provider';
import type {
  AgentListResponse,
  TEndpointsConfig,
  TMessage,
  TConversation,
  TStartupConfig,
  TPreset,
} from 'librechat-data-provider';
import type { QueryClient } from '@tanstack/react-query';
import {
  clearModelForNonEphemeralAgent,
  removeUnavailableTools,
  specDisplayFieldReset,
  processValidSettings,
  mergeQuerySettingsWithSpec,
  getModelSpecPreset,
  getConvoSwitchLogic,
  resolveAgentSpec,
  hasOpenPopup,
  logger,
} from '~/utils';
import {
  startupConfigKey,
  useMCPServersQuery,
  useGetAgentByIdQuery,
  getAgentListQueryData,
  setAgentListQueryData,
} from '~/data-provider';
import {
  useHasAccess,
  useAgentsMap,
  useAuthContext,
  activateCatalog,
  useDefaultConvo,
  useSubmitMessage,
} from '~/hooks';
import { MCP_SEARCH_PARAM, parseMcpQueryParam, resolveUrlMcpSelection } from './mcp';
import { EDITOR_PARAMS } from '~/components/Workspace/Editor/params';
import { useChatSettings } from '~/Providers/ChatSettingsContext';
import { useChatContext, useChatFormContext } from '~/Providers';
import { isHistoryRevalidating } from '~/hooks/Chat/ask/guards';
import { consumeComposerQuery } from '~/utils/drafts';
import { consumeQueuedPrompt } from './queuedPrompt';
import store from '~/store';

const PROJECT_ID_SEARCH_PARAM = 'projectId';

/** What the history observer reports while a submission waits for the history to settle. */
const HISTORY_SETTLING_PROPS: Array<'status' | 'fetchStatus' | 'dataUpdatedAt'> = [
  'status',
  'fetchStatus',
  'dataUpdatedAt',
];
const NO_PROPS: never[] = [];

const injectAgentIntoAgentsMap = (
  queryClient: QueryClient,
  agent: AgentListResponse['data'][number],
) => {
  const editCacheKey = [QueryKeys.agents, { requiredPermission: PermissionBits.EDIT }];
  const editCache = getAgentListQueryData(queryClient, editCacheKey);

  if (editCache?.data && !editCache.data.some((cachedAgent) => cachedAgent.id === agent.id)) {
    // Inject agent into EDIT cache so dropdown can display it
    const updatedCache = {
      ...editCache,
      data: [agent, ...editCache.data],
    };
    setAgentListQueryData(queryClient, editCacheKey, updatedCache);
    logger.log('agent', 'Injected URL agent into cache:', agent);
  }
};

/** Stages URL prompts, then auto-submits once normalized conversation settings match. */
export default function useQueryParams({
  textAreaRef,
  routed = true,
  routePending = false,
  targetReady = true,
  onBeforePrompt,
  onPromptSettled,
}: {
  textAreaRef: React.RefObject<HTMLTextAreaElement>;
  /**
   * Whether this composer is the one the route's query addresses. One beside it holds another
   * conversation, which the route never names, so it does not watch the query at all.
   */
  routed?: boolean;
  routePending?: boolean;
  targetReady?: boolean;
  onBeforePrompt?: () => void;
  onPromptSettled?: (text: string, conversationId: string | null | undefined) => void;
}) {
  const maxAttempts = 50;
  const attemptsRef = useRef(0);
  const MAX_SETTINGS_WAIT_MS = 3000;
  const REFUSED_RETRY_MS = 50;
  const processedRef = useRef(false);
  const pendingSubmitRef = useRef(false);
  const validatingRef = useRef(false);
  const submissionHandledRef = useRef(false);
  const refusalRetriedRef = useRef(false);
  const waitedForTargetRef = useRef(!targetReady);
  if (!targetReady) waitedForTargetRef.current = true;
  const promptTextRef = useRef<string | null>(null);
  const validSettingsRef = useRef<TPreset | null>(null);
  const pendingMcpRef = useRef<string[] | null>(null);
  const expectedMcpRef = useRef<string[] | null>(null);
  const settingsTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const awaitingHistoryRef = useRef(false);
  /** Mirrors the ref for the one thing that has to render on it: the history observer below
   *  listens only while a submission is waiting. */
  const [awaitingHistory, setAwaitingHistory] = useState(false);
  const [retryTick, setRetryTick] = useState(0);
  const requestIdRef = useRef(0);
  const [submissionStatus, setSubmissionStatus] = useState<'idle' | 'preparing' | 'failed'>('idle');

  const routePendingRef = useRef(routePending);
  routePendingRef.current = routePending;
  const targetReadyRef = useRef(targetReady);
  targetReadyRef.current = targetReady;
  const onPromptSettledRef = useRef(onPromptSettled);
  onPromptSettledRef.current = onPromptSettled;
  const methods = useChatFormContext();
  const [searchParams, setSearchParams] = useSearchParams();
  const setSearchParamsRef = useRef(setSearchParams);
  setSearchParamsRef.current = setSearchParams;
  const location = useLocation();
  const searchIdentity = useMemo(() => {
    const params = new URLSearchParams(searchParams);
    params.sort();
    return params.toString();
  }, [searchParams]);
  const requestIdentity = useMemo(() => {
    const params = new URLSearchParams(searchIdentity);
    params.delete(PROJECT_ID_SEARCH_PARAM);
    return params.toString();
  }, [searchIdentity]);
  const previousRequestIdentityRef = useRef(requestIdentity);
  const route = {
    pathname: location.pathname,
    search: searchIdentity,
    projectId: searchParams.get(PROJECT_ID_SEARCH_PARAM),
  };
  const originRouteRef = useRef(route);
  const routeRef = useRef(route);
  routeRef.current = route;
  const originConversationRef = useRef<string | null | undefined>(null);
  const destinationRef = useRef<{
    conversationId: string;
    chatProjectId: TConversation['chatProjectId'];
    route: typeof route;
  } | null>(null);
  const cancelledRef = useRef(false);
  const mountedRef = useRef(true);
  const getDefaultConversation = useDefaultConvo();
  const modularChat = useRecoilValue(store.modularChat);
  const availableTools = useRecoilValue(store.availableTools);
  const { submitMessage } = useSubmitMessage();
  const submitMessageRef = useRef(submitMessage);
  submitMessageRef.current = submitMessage;

  const queryClient = useQueryClient();
  const { conversation, newConversation, isSubmitting, index = 0 } = useChatContext();
  /**
   * A new chat has no run of its own, so a busy composer there is still releasing the run of the
   * conversation it just left (a queued message started in a new chat navigates mid-run). `ask`
   * refuses until a commit without that run has flushed its effects, so the auto-submit waits for
   * an effect of this hook to observe one instead of spending its only attempt on that refusal.
   */
  const composerReleasedRef = useRef(!isSubmitting);
  if (isSubmitting) {
    composerReleasedRef.current = false;
  }

  const urlAgentId = searchParams.get('agent_id') || '';
  const { data: urlAgent } = useGetAgentByIdQuery(urlAgentId);

  const canUseMcp = useHasAccess({
    permissionType: PermissionTypes.MCP_SERVERS,
    permission: Permissions.USE,
  });
  const canUseMcpRef = useRef(canUseMcp);
  canUseMcpRef.current = canUseMcp;
  const requestedMcpServers = useMemo(() => parseMcpQueryParam(searchParams), [searchParams]);
  const shouldLoadMcpServers =
    routed &&
    requestedMcpServers.length > 0 &&
    canUseMcp &&
    !urlAgentId &&
    !isAgentsEndpoint(searchParams.get('endpoint')) &&
    (conversation?.conversationId == null ||
      conversation.conversationId === Constants.NEW_CONVO ||
      location.pathname === `/c/${Constants.NEW_CONVO}`);

  useEffect(() => {
    if (shouldLoadMcpServers) {
      activateCatalog('mcpServers');
    }
  }, [shouldLoadMcpServers]);

  const mcpServersQuery = useMCPServersQuery({ enabled: shouldLoadMcpServers });
  const mcpServersDataRef = useRef(mcpServersQuery.data);
  mcpServersDataRef.current = mcpServersQuery.data;
  const mcpServersSettledRef = useRef(
    mcpServersQuery.data !== undefined || mcpServersQuery.isError,
  );
  mcpServersSettledRef.current = mcpServersQuery.data !== undefined || mcpServersQuery.isError;

  const { useEphemeralAgentState } = useChatSettings();
  const { ephemeralAgent: newEphemeralAgent, setEphemeralAgent: setNewEphemeralAgent } =
    useEphemeralAgentState(Constants.NEW_CONVO);
  const newEphemeralAgentRef = useRef(newEphemeralAgent);
  newEphemeralAgentRef.current = newEphemeralAgent;

  const getPreservedSearchParams = useCallback(() => {
    const preservedParams = new URLSearchParams();
    const projectId = routeRef.current.projectId;
    if (projectId) {
      preservedParams.set(PROJECT_ID_SEARCH_PARAM, projectId);
    }
    /* The editor dialog is not a chat setting: consuming the chat's query must not close it. */
    const current = new URLSearchParams(window.location.search);
    for (const key of EDITOR_PARAMS) {
      const value = current.get(key);
      if (value != null) {
        preservedParams.set(key, value);
      }
    }
    return preservedParams;
  }, []);

  const conversationRef = useRef(conversation);
  conversationRef.current = conversation;

  const clearConsumedSearchParams = useCallback(() => {
    const params = getPreservedSearchParams();
    consumeComposerQuery(
      index,
      conversationRef.current?.conversationId ?? Constants.NEW_CONVO,
      routeRef.current.pathname,
      routeRef.current.search,
      params.toString(),
    );
    setSearchParamsRef.current(params, { replace: true });
  }, [index, getPreservedSearchParams]);

  const awaitsComposerRelease = useCallback(() => {
    const conversationId = conversationRef.current?.conversationId;
    return (
      !composerReleasedRef.current &&
      (conversationId == null || conversationId === Constants.NEW_CONVO)
    );
  }, []);

  const ownsComposer = useCallback(() => {
    const currentId = conversationRef.current?.conversationId;
    const current = routeRef.current;
    return (
      ((current.projectId === originRouteRef.current.projectId &&
        current.pathname === originRouteRef.current.pathname) ||
        (destinationRef.current != null &&
          current.pathname === destinationRef.current.route.pathname &&
          current.projectId === destinationRef.current.route.projectId)) &&
      (!processedRef.current ||
        currentId == null ||
        currentId === originConversationRef.current ||
        currentId === destinationRef.current?.conversationId) &&
      (destinationRef.current == null ||
        currentId !== destinationRef.current.conversationId ||
        (conversationRef.current?.chatProjectId ?? null) === destinationRef.current.chatProjectId)
    );
  }, []);

  const ownsRequest = useCallback(
    (requestId = requestIdRef.current) =>
      requestId === requestIdRef.current &&
      mountedRef.current &&
      !cancelledRef.current &&
      ((routeRef.current.pathname === originRouteRef.current.pathname &&
        routeRef.current.search === originRouteRef.current.search) ||
        (routeRef.current.pathname === destinationRef.current?.route.pathname &&
          routeRef.current.search === destinationRef.current.route.search)) &&
      ownsComposer(),
    [ownsComposer],
  );

  /** Match the route that useNewConvo writes, including its inherited project. */
  const expectDestination = useCallback((template: Partial<TConversation>) => {
    const conversationId = template.conversationId ?? 'new';
    const params = new URLSearchParams(originRouteRef.current.search);
    params.delete(PROJECT_ID_SEARCH_PARAM);
    const projectId = conversationId === 'new' ? template.chatProjectId || null : null;
    if (projectId) {
      params.set(PROJECT_ID_SEARCH_PARAM, projectId);
    }
    params.sort();
    destinationRef.current = {
      conversationId,
      chatProjectId: template.chatProjectId ?? null,
      route: { pathname: `/c/${conversationId}`, search: params.toString(), projectId },
    };
  }, []);

  /** Existing chats refuse sends until their history has loaded and settled. */
  const isHistoryPending = useCallback(() => {
    const conversationId = conversationRef.current?.conversationId;
    if (conversationId == null || conversationId === Constants.NEW_CONVO) {
      return false;
    }
    const state = queryClient.getQueryState([QueryKeys.messages, conversationId]);
    if (state?.status === 'error') {
      return false;
    }
    return state?.data == null || isHistoryRevalidating(queryClient, conversationId);
  }, [queryClient]);

  const cancelRequest = useCallback(() => {
    requestIdRef.current += 1;
    cancelledRef.current = true;
    processedRef.current = true;
    submissionHandledRef.current = true;
    refusalRetriedRef.current = false;
    pendingSubmitRef.current = false;
    pendingMcpRef.current = null;
    expectedMcpRef.current = null;
    validatingRef.current = false;
    if (settingsTimeoutRef.current) {
      clearTimeout(settingsTimeoutRef.current);
      settingsTimeoutRef.current = null;
    }
    setSubmissionStatus('idle');
  }, []);

  useEffect(() => {
    const identityChanged = previousRequestIdentityRef.current !== requestIdentity;
    previousRequestIdentityRef.current = requestIdentity;
    const prompt = searchParams.get('prompt') || searchParams.get('q');
    const hasMcp = searchParams.has(MCP_SEARCH_PARAM);
    if (identityChanged && (prompt || hasMcp)) {
      /** Project rewrites retain this identity; a new prompt or MCP URL starts a separate request. */
      if (settingsTimeoutRef.current) {
        clearTimeout(settingsTimeoutRef.current);
        settingsTimeoutRef.current = null;
      }
      requestIdRef.current += 1;
      attemptsRef.current = 0;
      awaitingHistoryRef.current = false;
      setAwaitingHistory(false);
      processedRef.current = false;
      submissionHandledRef.current = false;
      refusalRetriedRef.current = false;
      waitedForTargetRef.current = !targetReadyRef.current;
      pendingSubmitRef.current = false;
      pendingMcpRef.current = null;
      expectedMcpRef.current = null;
      validatingRef.current = false;
      promptTextRef.current = null;
      validSettingsRef.current = null;
      originConversationRef.current = null;
      destinationRef.current = null;
      originRouteRef.current = routeRef.current;
      cancelledRef.current = false;
      setSubmissionStatus('idle');
    }
    if (
      ((!submissionHandledRef.current || validatingRef.current || pendingMcpRef.current != null) &&
        !ownsRequest()) ||
      (submissionStatus === 'failed' && !ownsComposer())
    ) {
      cancelRequest();
    }
  }, [
    location,
    conversation,
    searchIdentity,
    requestIdentity,
    searchParams,
    submissionStatus,
    ownsComposer,
    ownsRequest,
    cancelRequest,
  ]);

  const areConversationSettingsApplied = useCallback(() => {
    const convo = conversationRef.current;
    if (!convo || isRetiredEndpoint(convo.endpoint) || isRetiredEndpoint(convo.endpointType))
      return false;
    if (!validSettingsRef.current) return true;

    const endpointsConfig = queryClient.getQueryData<TEndpointsConfig>([QueryKeys.endpoints]) ?? {};
    const normalizedSettings = convo.endpoint
      ? parseConvo({
          endpoint: convo.endpoint as EModelEndpoint,
          endpointType: convo.endpointType as EModelEndpoint | null | undefined,
          conversation: validSettingsRef.current,
          defaultParamsEndpoint: getDefaultParamsEndpoint(endpointsConfig, convo.endpoint),
        })
      : validSettingsRef.current;

    for (const [key, value] of Object.entries(validSettingsRef.current)) {
      if (['presetOverride', 'iconURL', 'modelLabel'].includes(key)) {
        continue;
      }

      let expectedValue = normalizedSettings?.[key];
      if (key === 'endpoint' || (key === 'tools' && value != null)) {
        expectedValue = value;
      } else if (key === 'endpointType') {
        expectedValue = value ?? getEndpointField(endpointsConfig, convo.endpoint, 'type');
      }
      if (!isEqual(convo[key], expectedValue)) {
        return false;
      }
    }

    return true;
  }, [queryClient]);

  const areSettingsApplied = useCallback(() => {
    if (!areConversationSettingsApplied()) {
      return false;
    }
    if (pendingMcpRef.current != null) {
      return false;
    }
    if (
      expectedMcpRef.current != null &&
      !isEqual(newEphemeralAgentRef.current?.mcp, expectedMcpRef.current)
    ) {
      return false;
    }
    return true;
  }, [areConversationSettingsApplied]);

  const applyPendingMcp = useCallback(() => {
    const requested = pendingMcpRef.current;
    if (!requested) {
      return false;
    }
    if (!areConversationSettingsApplied() || !mcpServersSettledRef.current) {
      return false;
    }
    const startupConfig = queryClient.getQueryData<TStartupConfig>(startupConfigKey(true));
    const resolved = resolveUrlMcpSelection({
      requested,
      loadedServers: mcpServersDataRef.current,
      conversation: conversationRef.current,
      startupConfig,
    });
    pendingMcpRef.current = null;
    if (resolved != null) {
      expectedMcpRef.current = resolved;
      setNewEphemeralAgent((prev) =>
        isEqual(prev?.mcp, resolved) ? prev : { ...(prev ?? {}), mcp: resolved },
      );
    }
    return true;
  }, [areConversationSettingsApplied, queryClient, setNewEphemeralAgent]);

  /**
   * Applies settings from URL query parameters to create a new conversation.
   * Handles model spec lookup, endpoint normalization, and conversation switching logic.
   * Ensures tools compatibility and preserves existing conversation when appropriate.
   */
  const newQueryConvo = useCallback(
    (_newPreset?: TPreset) => {
      if (!_newPreset) {
        return;
      }
      let newPreset = removeUnavailableTools(_newPreset, availableTools);
      const startupConfig = queryClient.getQueryData<TStartupConfig>(startupConfigKey(true));
      if (newPreset.spec != null && newPreset.spec !== '') {
        const modelSpecs = startupConfig?.modelSpecs?.list ?? [];
        const spec = modelSpecs.find((s) => s.name === newPreset.spec);
        if (spec) {
          newPreset = mergeQuerySettingsWithSpec(getModelSpecPreset(spec), newPreset);
        }
        /** Hidden specs remain opaque here and are resolved server-side by name. */
      } else if (
        !new URLSearchParams(routeRef.current.search).has('spec') &&
        newPreset.spec == null &&
        isAgentsEndpoint(newPreset.endpoint)
      ) {
        const spec = resolveAgentSpec(startupConfig?.modelSpecs, newPreset.agent_id);
        const specPreset = getModelSpecPreset(spec);
        if (specPreset) {
          newPreset = specPreset;
        }
      }

      let newEndpoint = newPreset.endpoint ?? '';
      const endpointsConfig = queryClient.getQueryData<TEndpointsConfig>([QueryKeys.endpoints]);

      if (newEndpoint && endpointsConfig && !endpointsConfig[newEndpoint]) {
        const normalizedNewEndpoint = newEndpoint.toLowerCase();
        for (const [key, value] of Object.entries(endpointsConfig)) {
          if (
            value &&
            value.type === EModelEndpoint.custom &&
            key.toLowerCase() === normalizedNewEndpoint
          ) {
            newEndpoint = key;
            newPreset.endpoint = key;
            newPreset.endpointType = EModelEndpoint.custom;
            break;
          }
        }
      }

      clearModelForNonEphemeralAgent(newPreset);
      validSettingsRef.current = newPreset;
      if (areConversationSettingsApplied()) {
        return true;
      }

      const {
        template,
        shouldSwitch,
        isNewModular,
        newEndpointType,
        isCurrentModular,
        isExistingConversation,
      } = getConvoSwitchLogic({
        newEndpoint,
        modularChat,
        conversation,
        endpointsConfig,
      });

      const resetFields =
        newPreset.spec == null
          ? specDisplayFieldReset
          : {
              spec: newPreset.spec,
              iconURL: newPreset.iconURL ?? null,
              modelLabel: newPreset.modelLabel ?? null,
              greeting: newPreset.greeting ?? undefined,
            };
      if (newPreset.spec == null) {
        Object.assign(template, specDisplayFieldReset);
        newPreset = { ...newPreset, ...specDisplayFieldReset };
      } else {
        Object.assign(template, resetFields);
      }

      // Sync agent_id from newPreset to template, then clear model if non-ephemeral agent
      if (newPreset.agent_id) {
        template.agent_id = newPreset.agent_id;
      }
      clearModelForNonEphemeralAgent(template);

      const isModular = isCurrentModular && isNewModular && shouldSwitch;
      if (isExistingConversation && isModular) {
        template.endpointType = newEndpointType as EModelEndpoint | undefined;

        const currentConvo = getDefaultConversation({
          /* target endpointType is necessary to avoid endpoint mixing */
          conversation: {
            ...(conversation ?? {}),
            endpointType: template.endpointType,
            ...resetFields,
          },
          preset: template,
          cleanOutput: newPreset.spec != null && newPreset.spec !== '',
        });

        /* We don't reset the latest message, only when changing settings mid-converstion */
        logger.log('conversation', 'Switching conversation from query params', currentConvo);
        expectDestination(currentConvo);
        newConversation({
          template: currentConvo,
          preset: newPreset,
          keepAddedConvos: true,
          keepComposerState: true,
        });
        return true;
      }

      const newTemplate = {
        chatProjectId: conversation?.chatProjectId ?? null,
        ...(newPreset.agent_id ? { agent_id: newPreset.agent_id } : {}),
      };
      expectDestination(newTemplate);
      newConversation({
        template: newTemplate,
        preset: newPreset,
        keepAddedConvos: true,
        keepComposerState: true,
      });
      return true;
    },
    [
      areConversationSettingsApplied,
      expectDestination,
      queryClient,
      modularChat,
      conversation,
      availableTools,
      newConversation,
      getDefaultConversation,
    ],
  );

  const restoreUrlPrompt = useCallback(() => {
    const prompt = promptTextRef.current;
    if (refusalRetriedRef.current) return;
    if (ownsRequest() && prompt != null && methods.getValues('text') !== prompt) {
      methods.setValue('text', prompt, { shouldValidate: true });
    }
  }, [methods, ownsRequest]);

  const settlePrompt = useCallback(() => {
    if (!ownsRequest() || promptTextRef.current == null) {
      return;
    }
    onPromptSettledRef.current?.(
      methods.getValues('text'),
      destinationRef.current?.conversationId ?? conversationRef.current?.conversationId,
    );
  }, [methods, ownsRequest]);

  /**
   * Consumes an auto-submit once, leaving a refused submission in the composer. Callers reach it
   * only with the requested settings in place, so the settings wait ends here even when the send
   * itself still waits for the composer or the history.
   */
  const processSubmission = useCallback(() => {
    if (
      routePendingRef.current ||
      !targetReadyRef.current ||
      submissionHandledRef.current ||
      !pendingSubmitRef.current ||
      !promptTextRef.current ||
      !ownsRequest()
    ) {
      return;
    }

    setSubmissionStatus('preparing');
    if (settingsTimeoutRef.current) {
      clearTimeout(settingsTimeoutRef.current);
      settingsTimeoutRef.current = null;
    }
    if (awaitsComposerRelease()) {
      return;
    }

    awaitingHistoryRef.current = isHistoryPending();
    setAwaitingHistory(awaitingHistoryRef.current);
    if (awaitingHistoryRef.current) {
      return;
    }

    submissionHandledRef.current = true;
    pendingSubmitRef.current = false;

    restoreUrlPrompt();
    const requestId = requestIdRef.current;
    validatingRef.current = true;
    const cleanUp = () => {
      if (requestId !== requestIdRef.current) {
        return;
      }
      validatingRef.current = false;
      if (ownsRequest(requestId)) {
        clearConsumedSearchParams();
      }
    };
    methods.handleSubmit(
      (data) => {
        if (!ownsRequest(requestId)) {
          return;
        }
        if (
          (validSettingsRef.current ||
            pendingMcpRef.current != null ||
            expectedMcpRef.current != null) &&
          !areSettingsApplied()
        ) {
          setSubmissionStatus('failed');
          settlePrompt();
          cleanUp();
          return;
        }
        const trimmed = data.text?.trim();
        if (
          trimmed &&
          (!refusalRetriedRef.current || data.text === promptTextRef.current) &&
          submitMessageRef.current(data) !== false
        ) {
          setSubmissionStatus('idle');
          logger.log('conversation', 'Message submitted from query params');
        } else if (trimmed && waitedForTargetRef.current && !refusalRetriedRef.current) {
          refusalRetriedRef.current = true;
          validatingRef.current = false;
          submissionHandledRef.current = false;
          pendingSubmitRef.current = true;
          settingsTimeoutRef.current = setTimeout(() => {
            settingsTimeoutRef.current = null;
            if (requestId === requestIdRef.current && mountedRef.current) {
              setRetryTick((tick) => tick + 1);
            }
          }, REFUSED_RETRY_MS);
          return;
        } else {
          setSubmissionStatus('idle');
          settlePrompt();
        }
        cleanUp();
      },
      () => {
        if (ownsRequest(requestId)) {
          setSubmissionStatus('idle');
          settlePrompt();
        }
        cleanUp();
      },
    )();
  }, [
    methods,
    ownsRequest,
    isHistoryPending,
    areSettingsApplied,
    awaitsComposerRelease,
    clearConsumedSearchParams,
    restoreUrlPrompt,
    settlePrompt,
  ]);

  /**
   * Bounds the wait for the requested settings, never the wait for the composer. The timer can
   * fire between the commit that applied them and that commit's effects, so it reads them again
   * before reporting a failure.
   */
  const armSettingsTimeout = useCallback(() => {
    if (settingsTimeoutRef.current || routePendingRef.current || !targetReadyRef.current) return;
    const requestId = requestIdRef.current;
    settingsTimeoutRef.current = setTimeout(() => {
      if (requestId !== requestIdRef.current) {
        return;
      }
      settingsTimeoutRef.current = null;
      if (routePendingRef.current || !targetReadyRef.current) return;
      if (!ownsRequest()) {
        cancelRequest();
        return;
      }
      if (!submissionHandledRef.current && pendingSubmitRef.current) {
        applyPendingMcp();
        if (areSettingsApplied()) {
          processSubmission();
          return;
        }
        restoreUrlPrompt();
        pendingSubmitRef.current = false;
        pendingMcpRef.current = null;
        expectedMcpRef.current = null;
        submissionHandledRef.current = true;
        setSubmissionStatus('failed');
        logger.log('conversation', 'Settings application timeout, retaining prompt');
        settlePrompt();
        clearConsumedSearchParams();
      }
    }, MAX_SETTINGS_WAIT_MS);
  }, [
    ownsRequest,
    cancelRequest,
    applyPendingMcp,
    areSettingsApplied,
    processSubmission,
    restoreUrlPrompt,
    settlePrompt,
    clearConsumedSearchParams,
  ]);

  const armMcpTimeout = useCallback(() => {
    if (settingsTimeoutRef.current || routePendingRef.current) return;
    const requestId = requestIdRef.current;
    settingsTimeoutRef.current = setTimeout(() => {
      if (requestId !== requestIdRef.current) {
        return;
      }
      settingsTimeoutRef.current = null;
      if (routePendingRef.current) return;
      if (!ownsRequest()) {
        cancelRequest();
        return;
      }
      if (pendingMcpRef.current != null && !pendingSubmitRef.current) {
        applyPendingMcp();
        pendingMcpRef.current = null;
        expectedMcpRef.current = null;
        settlePrompt();
        clearConsumedSearchParams();
      }
    }, MAX_SETTINGS_WAIT_MS);
  }, [ownsRequest, cancelRequest, applyPendingMcp, settlePrompt, clearConsumedSearchParams]);

  /** Observes the history the composer sends from, so a retry runs after the
   * render that derives the latest message from it, not during the cache write.
   * Only while a submission waits on it: every streamed delta is a write to this
   * query, and an observer that always listened would render the composer for
   * each one. */
  const historyKey = [QueryKeys.messages, conversation?.conversationId ?? ''];
  const history = useQuery<TMessage[]>(
    historyKey,
    async () => queryClient.getQueryData<TMessage[]>(historyKey) ?? [],
    {
      enabled: false,
      notifyOnChangeProps: awaitingHistory ? HISTORY_SETTLING_PROPS : NO_PROPS,
    },
  );
  useEffect(() => {
    if (awaitingHistoryRef.current && !isHistoryPending()) {
      processSubmission();
    }
  }, [
    awaitingHistory,
    history.status,
    history.fetchStatus,
    history.dataUpdatedAt,
    isHistoryPending,
    processSubmission,
  ]);

  useEffect(() => {
    if (!routed) {
      return;
    }
    const processQueryParams = () => {
      const queryParams: Record<string, string> = {};
      searchParams.forEach((value, key) => {
        queryParams[key] = value;
      });

      // Support both 'prompt' and 'q' as query parameters, with 'prompt' taking precedence
      const decodedPrompt = queryParams.prompt || queryParams.q || '';
      const shouldAutoSubmit = queryParams.submit?.toLowerCase() === 'true';
      const requestedMcp = parseMcpQueryParam(searchParams);
      delete queryParams.prompt;
      delete queryParams.q;
      delete queryParams.submit;
      delete queryParams[PROJECT_ID_SEARCH_PARAM];
      delete queryParams[MCP_SEARCH_PARAM];
      const validSettings = processValidSettings(queryParams);

      return { decodedPrompt, validSettings, shouldAutoSubmit, requestedMcp };
    };

    const requestId = requestIdRef.current;
    const intervalId = setInterval(() => {
      if (requestId !== requestIdRef.current) {
        clearInterval(intervalId);
        return;
      }
      if (processedRef.current || attemptsRef.current >= maxAttempts) {
        clearInterval(intervalId);
        if (attemptsRef.current >= maxAttempts) {
          console.warn('Max attempts reached, failed to process parameters');
        }
        return;
      }

      if (!ownsRequest()) {
        cancelRequest();
        clearInterval(intervalId);
        return;
      }

      const currentConversation = conversationRef.current;
      if (
        routePendingRef.current ||
        !currentConversation ||
        (currentConversation.conversationId != null &&
          routeRef.current.pathname !== `/c/${currentConversation.conversationId}`)
      ) {
        return;
      }
      attemptsRef.current += 1;
      if (!textAreaRef.current) {
        return;
      }
      const { decodedPrompt, validSettings, shouldAutoSubmit, requestedMcp } = processQueryParams();
      if (decodedPrompt && promptTextRef.current == null) {
        promptTextRef.current = decodedPrompt;
        onBeforePrompt?.();
        methods.setValue('text', decodedPrompt, { shouldValidate: true });
        if (!hasOpenPopup()) {
          textAreaRef.current.focus();
          textAreaRef.current.setSelectionRange(decodedPrompt.length, decodedPrompt.length);
        }
      }

      const startupConfig = queryClient.getQueryData<TStartupConfig>(startupConfigKey(true));
      if (!startupConfig) {
        return;
      }
      const hasSettings = Object.keys(validSettings).length > 0;
      const targetIsNewConvo =
        hasSettings ||
        conversationRef.current?.conversationId == null ||
        conversationRef.current.conversationId === Constants.NEW_CONVO;
      const shouldApplyMcp =
        requestedMcp.length > 0 &&
        canUseMcpRef.current &&
        targetIsNewConvo &&
        !validSettings.agent_id &&
        !isAgentsEndpoint(validSettings.endpoint);
      pendingMcpRef.current = shouldApplyMcp ? requestedMcp : null;
      expectedMcpRef.current = null;

      const queuedSend =
        shouldAutoSubmit &&
        location.pathname === '/c/new' &&
        consumeQueuedPrompt(location.state?.queuedPromptId, decodedPrompt);
      const autoSubmitAllowed = queuedSend || startupConfig.autoSubmitFromUrlOptIn === true;
      const willAutoSubmit = shouldAutoSubmit && autoSubmitAllowed;

      if (!willAutoSubmit) {
        submissionHandledRef.current = true;
      }

      /** Mark processing as complete and clean up as needed */
      const success = () => {
        processedRef.current = true;
        logger.log('conversation', 'Query parameters processed successfully');
        clearInterval(intervalId);

        // Defer URL cleanup until submission or pending MCP preselection finishes
        if (
          (!willAutoSubmit || !decodedPrompt.trim()) &&
          pendingMcpRef.current == null &&
          ownsRequest()
        ) {
          settlePrompt();
          clearConsumedSearchParams();
        }
      };

      originConversationRef.current = conversationRef.current?.conversationId;
      const settingsAccepted = !hasSettings || newQueryConvo(validSettings) === true;
      if (settingsAccepted && pendingMcpRef.current != null) {
        applyPendingMcp();
      }
      if (willAutoSubmit && decodedPrompt.trim()) {
        pendingSubmitRef.current = true;
        setSubmissionStatus('preparing');
        if (!settingsAccepted) {
          pendingSubmitRef.current = false;
          pendingMcpRef.current = null;
          expectedMcpRef.current = null;
          submissionHandledRef.current = true;
          setSubmissionStatus('failed');
        } else if (areSettingsApplied()) {
          processSubmission();
        } else {
          setSubmissionStatus('preparing');
          armSettingsTimeout();
        }
      } else {
        submissionHandledRef.current = true;
        if (pendingMcpRef.current != null) {
          armMcpTimeout();
        }
      }

      success();
    }, 100);

    return () => {
      clearInterval(intervalId);
    };
  }, [
    searchParams,
    location.pathname,
    location.state,
    routed,
    requestIdentity,
    methods,
    textAreaRef,
    onBeforePrompt,
    routePending,
    settlePrompt,
    newQueryConvo,
    newConversation,
    submitMessage,
    clearConsumedSearchParams,
    queryClient,
    processSubmission,
    armSettingsTimeout,
    armMcpTimeout,
    applyPendingMcp,
    areSettingsApplied,
    restoreUrlPrompt,
    ownsRequest,
    cancelRequest,
  ]);

  /** Declared ahead of the retry below, so that effect already sees the release it reacts to. */
  useEffect(() => {
    if (!isSubmitting) {
      composerReleasedRef.current = true;
    }
  }, [isSubmitting]);

  useEffect(() => {
    if (routePending) {
      if (settingsTimeoutRef.current) clearTimeout(settingsTimeoutRef.current);
      settingsTimeoutRef.current = null;
      return;
    }
    if (!processedRef.current || !conversation || !ownsRequest()) {
      return;
    }

    if (pendingMcpRef.current != null) {
      const resolvedNow = applyPendingMcp();
      if (!pendingSubmitRef.current) {
        if (resolvedNow) {
          if (settingsTimeoutRef.current) {
            clearTimeout(settingsTimeoutRef.current);
            settingsTimeoutRef.current = null;
          }
          settlePrompt();
          clearConsumedSearchParams();
        } else {
          armMcpTimeout();
        }
        return;
      }
    }

    if (!targetReady) {
      if (settingsTimeoutRef.current) clearTimeout(settingsTimeoutRef.current);
      settingsTimeoutRef.current = null;
      return;
    }
    // Only proceed if we've already processed URL parameters but haven't yet handled submission
    if (submissionHandledRef.current || !pendingSubmitRef.current) {
      return;
    }

    restoreUrlPrompt();
    if (areSettingsApplied()) {
      logger.log('conversation', 'Settings fully applied, processing submission');
      processSubmission();
    } else {
      armSettingsTimeout();
    }
  }, [
    conversation,
    routePending,
    targetReady,
    isSubmitting,
    retryTick,
    mcpServersQuery.data,
    mcpServersQuery.isError,
    newEphemeralAgent,
    applyPendingMcp,
    processSubmission,
    armSettingsTimeout,
    armMcpTimeout,
    areSettingsApplied,
    restoreUrlPrompt,
    settlePrompt,
    clearConsumedSearchParams,
    ownsRequest,
  ]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (settingsTimeoutRef.current) {
        clearTimeout(settingsTimeoutRef.current);
      }
    };
  }, []);

  const { isAuthenticated } = useAuthContext();
  const agentsMap = useAgentsMap({ isAuthenticated });
  useEffect(() => {
    if (urlAgent) {
      injectAgentIntoAgentsMap(queryClient, urlAgent);
    }
  }, [urlAgent, queryClient, agentsMap]);

  const clearSettingsError = useCallback(() => setSubmissionStatus('idle'), []);

  return {
    clearSettingsError,
    isPreparing: submissionStatus === 'preparing' && ownsRequest(),
    settingsError: submissionStatus === 'failed' && ownsComposer(),
  };
}
