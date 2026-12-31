import { useContext, useMemo, useRef } from 'react';
import { useAtomValue, useStore } from 'jotai';
import { useQueryClient } from '@tanstack/react-query';
import { Constants, QueryKeys } from 'librechat-data-provider';
import { useResumeSubmit as resumeWithHost } from '@librechat/chat/components';
import { activeGenerationCreatedAtByConvoId, liveApprovalModeFamily } from '@librechat/chat/react';
import type { ApprovalResumeCallbacks, ApprovalResumeHost } from '@librechat/chat/react';
import {
  useSubmitAskAnswerMutation,
  useSubmitToolInputsMutation,
  useSubmitToolApprovalMutation,
} from '~/data-provider';
import { useChatSettings } from '~/Providers/ChatSettingsContext';
import { readPendingApproval } from '~/utils/draftApproval';
import { getCardDraftId, setDraft } from '~/utils/drafts';
import { ChatContext } from '~/Providers/ChatContext';
import { clearWaitingJob } from '~/hooks/SSE/cache';

export {
  ApprovalProvider as default,
  ResumeSubmitContext,
  useApprovalContext,
  useAskSubmitStatus,
} from '@librechat/chat/components';
export type { ResumeSubmitTransport, ToolApprovalDecisionDraft } from '@librechat/chat/components';

function isStalePauseError(error: unknown): boolean {
  if (error == null || typeof error !== 'object') {
    return false;
  }
  const status =
    (error as { status?: number; response?: { status?: number } }).response?.status ??
    (error as { status?: number }).status;
  return status === 404 || status === 409 || status === 410;
}

/** A decision may wait for minutes. Its outcome counts although the chat was left meanwhile, which
 *  the callbacks of `mutate` do not hear. */
const settle = (
  sent: Promise<unknown>,
  { onSuccess, onError }: ApprovalResumeCallbacks,
  queryClient: ReturnType<typeof useQueryClient>,
  conversationId: string,
  actionId?: string,
): void => {
  void sent.then(
    () => {
      void queryClient.cancelQueries([QueryKeys.activeJobs]);
      clearWaitingJob(queryClient, conversationId);
      if (actionId) setDraft({ id: getCardDraftId(conversationId, actionId), value: '' });
      onSuccess();
    },
    (error) => {
      if (isStalePauseError(error)) {
        void queryClient.invalidateQueries([QueryKeys.activeJobs]);
      }
      onError(error);
    },
  );
};

/**
 * The app's resume adapter: conversation fields, ephemeral agent settings, and the
 * mutations that send a tool decision or an ask answer. The package hook owns the lock
 * and the status. Built here, not in the provider, so the composer can resume outside
 * `ApprovalProvider`. Package components that submit on their own (the composer review
 * panel) read it from `ApprovalResumeHostProvider`, so the app wraps them with this host.
 */
export function useChatApprovalHost(): ApprovalResumeHost {
  const chatContext = useContext(ChatContext);
  const queryClient = useQueryClient();
  const jotai = useStore();
  const { getEphemeralAgent } = useChatSettings();
  const approvalMutation = useSubmitToolApprovalMutation();
  const askMutation = useSubmitAskAnswerMutation();
  const inputMutation = useSubmitToolInputsMutation();
  const conversationId = chatContext?.conversation?.conversationId ?? Constants.NEW_CONVO;
  const activeGenerationCreatedAt = useAtomValue(
    activeGenerationCreatedAtByConvoId(conversationId),
  );
  const latest = useRef({
    chatContext,
    getEphemeralAgent,
    approvalMutation,
    askMutation,
    inputMutation,
    activeGenerationCreatedAt,
  });
  latest.current = {
    chatContext,
    getEphemeralAgent,
    approvalMutation,
    askMutation,
    inputMutation,
    activeGenerationCreatedAt,
  };

  return useMemo<ApprovalResumeHost>(
    () => ({
      readFields: () => {
        const current = latest.current;
        const conversation = current.chatContext?.conversation;
        const id = conversation?.conversationId;
        if (!id || id === Constants.NEW_CONVO) {
          return null;
        }
        // The picker and both resume actions must agree on whether a newer run
        // snapshot superseded the local choice. A fresh pick replaces that snapshot.
        const resumeCodeApprovalMode =
          jotai.get(liveApprovalModeFamily(id)) == null
            ? readPendingApproval(
                queryClient,
                id,
                jotai.get(activeGenerationCreatedAtByConvoId(id)),
              )
            : undefined;
        return {
          conversationId: id,
          ...(resumeCodeApprovalMode != null && { resumeCodeApprovalMode }),
          ...(current.activeGenerationCreatedAt != null && {
            generationCreatedAt: current.activeGenerationCreatedAt,
          }),
          endpoint: conversation.endpoint,
          endpointType: conversation.endpointType,
          agent_id: conversation.agent_id,
          model: conversation.model,
          spec: conversation.spec,
          // Ephemeral agents derive their instructions from promptPrefix. Re-send it so
          // the resumed run rebuilds the same graph and matches the server fingerprint.
          promptPrefix: conversation.promptPrefix,
          ephemeralAgent: current.getEphemeralAgent(id),
        };
      },
      submitToolApproval: (body, callbacks) => {
        settle(
          latest.current.approvalMutation.mutateAsync(body),
          callbacks,
          queryClient,
          body.conversationId,
          body.actionId,
        );
      },
      submitAskAnswer: (body, callbacks) => {
        settle(
          latest.current.askMutation.mutateAsync(body),
          callbacks,
          queryClient,
          body.conversationId,
          body.actionId,
        );
      },
      submitToolInputs: (body, callbacks) => {
        settle(
          latest.current.inputMutation.mutateAsync(body),
          callbacks,
          queryClient,
          body.conversationId,
        );
      },
      readMessages: () => {
        const chat = latest.current.chatContext;
        const messages = chat?.getMessages?.();
        if (chat == null || messages == null || chat.setMessages == null) {
          return null;
        }
        return { messages, setMessages: chat.setMessages };
      },
    }),
    [jotai, queryClient],
  );
}

/** App resume hook. The package owns readiness, locks and status; this supplies the host. */
export function useResumeSubmit() {
  const host = useChatApprovalHost();
  return resumeWithHost(host);
}
