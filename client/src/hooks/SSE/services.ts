import { useMemo } from 'react';
import { useStore } from 'jotai';
import { Constants } from 'librechat-data-provider';
import { useQueryClient } from '@tanstack/react-query';
import { submissionByIndex } from '@librechat/chat/react';
import { useParams, useNavigate, useLocation } from 'react-router-dom';
import type {
  DraftServices,
  FocusServices,
  TitleServices,
  EventServices,
  TemplateServices,
  NavigationServices,
  EventServicesParams,
  ConversationCacheServices,
  FileServices,
  ArtifactServices,
} from '@librechat/chat/react';
import type { TStartupConfig } from 'librechat-data-provider';
import type { QueryClient } from '@tanstack/react-query';
import {
  logger,
  setDraft,
  scrollToEnd,
  requestChatFocus,
  withoutListFlags,
  setDocumentTitle,
  applyServerReplyStamp,
  getConversationDraftId,
  upsertConvoInAllQueries,
  updateConvoInAllQueries,
  adoptComposerConversation,
  markLocallyCommittedReply,
  removeConvoFromAllQueries,
} from '~/utils';
import {
  startupConfigKey,
  queueTitleGeneration,
  markTitleGenerationProcessed,
  useReconcileConversationCodeEnvironmentMutation,
} from '~/data-provider';
import { transferFileSearchPreference, withFileSearchPreference } from '~/hooks/Files/search';
import useFocusRegeneratedResponse from '~/hooks/Chat/useFocusRegeneratedResponse';
import { recoverDraftApproval, settleDraftApproval } from '~/utils/draftApproval';
import { getFailedCodeDecisionRequest } from '~/hooks/Agents/codeDecision';
import useGetConversation from '~/hooks/Conversations/useGetConversation';
import useDisplayAnswer from '~/components/Exhibit/useDisplayAnswer';
import { updateAttachmentCaches } from './useAttachmentHandler';
import { followResponseAtom } from '~/store/autoScroll';
import { useApplyAgentTemplate } from '~/hooks/Agents';
import { useLiveAnnouncer } from '~/Providers';
import { getConvoTitle } from './turns';

/** The sidebar, pinned, search and project lists, written through the helpers that walk every
 *  cached page. Arguments are forwarded as given, so each helper keeps its own defaults. */
export const createConversationCache = (queryClient: QueryClient): ConversationCacheServices => ({
  upsert: (conversation) => upsertConvoInAllQueries(queryClient, conversation),
  update: (...args) => updateConvoInAllQueries(queryClient, ...args),
  remove: (conversationId) => removeConvoFromAllQueries(queryClient, conversationId),
  listEntry: withoutListFlags,
  getTitle: (request) => getConvoTitle({ queryClient, ...request }),
  commitReply: (conversationId, stamp) => {
    markLocallyCommittedReply(queryClient, conversationId, stamp.lastResponseAt);
    applyServerReplyStamp(queryClient, conversationId, stamp);
  },
});

export const appTitleServices: TitleServices = {
  queue: (conversationId) => queueTitleGeneration(conversationId),
  markProcessed: (conversationId) => markTitleGenerationProcessed(conversationId),
  setDocumentTitle: (title) => setDocumentTitle(title),
};

export const appDraftServices: DraftServices = {
  save: (draft) => setDraft(draft),
  getId: (runIndex, conversationId) => getConversationDraftId(runIndex, conversationId),
  adopt: (conversation, conversationId, runIndex, options) => {
    if (options?.carryPreferences === true) {
      adoptComposerConversation(
        conversation,
        conversationId,
        runIndex,
        transferFileSearchPreference,
      );
      return;
    }
    adoptComposerConversation(conversation, conversationId, runIndex);
  },
};

/** The app's services behind the stream event handlers. Each group keeps its identity until
 *  what it reads changes, so the handlers built on it do too. */
export default function useEventServices({
  runIndex,
  setConversation,
}: EventServicesParams): EventServices {
  const queryClient = useQueryClient();
  const jotai = useStore();
  const getConversation = useGetConversation(runIndex);
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { conversationId } = useParams();
  const { announcePolite } = useLiveAnnouncer();
  const applyAgentTemplate = useApplyAgentTemplate();
  const showRegenerated = useFocusRegeneratedResponse();
  const { mutate: reconcileCodeDecision } =
    useReconcileConversationCodeEnvironmentMutation(setConversation);

  const drafts = useMemo<DraftServices>(
    () => ({
      ...appDraftServices,
      recoverApproval: (submission, id) =>
        recoverDraftApproval(queryClient, submission, id, jotai.get(submissionByIndex(runIndex))),
      settleApproval: (submission, record) => settleDraftApproval(queryClient, submission, record),
    }),
    [queryClient, jotai, runIndex],
  );
  const conversations = useMemo(() => createConversationCache(queryClient), [queryClient]);
  const navigation = useMemo<NavigationServices>(
    () => ({
      pathname,
      conversationId,
      navigate,
      shows: (id) => getConversation()?.conversationId === id,
    }),
    [pathname, conversationId, navigate, getConversation],
  );
  const focus = useMemo<FocusServices>(
    () => ({
      announce: announcePolite,
      showRegenerated,
      focusComposer: () => requestChatFocus(),
      /* A reader who turned following off is moved by the message list alone. */
      scrollToEnd: () => {
        if (jotai.get(followResponseAtom)) {
          scrollToEnd();
        }
      },
    }),
    [announcePolite, showRegenerated, jotai],
  );
  const templates = useMemo<TemplateServices>(
    () => ({
      apply: ({ targetId, sourceId, ephemeralAgent, specName }) => {
        const current = getConversation();
        if (
          current?.endpoint &&
          (current.conversationId === targetId ||
            current.conversationId === (sourceId ?? Constants.NEW_CONVO)) &&
          (current.spec ?? '') !== (specName ?? '')
        ) {
          return;
        }
        applyAgentTemplate({
          targetId,
          sourceId,
          ephemeralAgent: withFileSearchPreference(targetId, ephemeralAgent),
          specName,
          startupConfig: queryClient.getQueryData<TStartupConfig>(startupConfigKey(true)),
        });
      },
      reconcileFailedCode: (submission, failedConversationId) => {
        const request = getFailedCodeDecisionRequest(submission, failedConversationId);
        if (request != null) reconcileCodeDecision(request);
      },
    }),
    [applyAgentTemplate, getConversation, reconcileCodeDecision, queryClient],
  );
  const onVersion = useDisplayAnswer();
  const artifacts = useMemo<ArtifactServices>(() => ({ onVersion }), [onVersion]);
  const files = useMemo<FileServices>(
    () => ({
      onAttachment: (attachment, replayed) =>
        updateAttachmentCaches(queryClient, attachment, replayed),
    }),
    [queryClient],
  );
  return useMemo(
    () => ({
      conversations,
      titles: appTitleServices,
      drafts,
      navigation,
      focus,
      templates,
      files,
      artifacts,
      logger,
    }),
    [conversations, drafts, navigation, focus, templates, files, artifacts],
  );
}
