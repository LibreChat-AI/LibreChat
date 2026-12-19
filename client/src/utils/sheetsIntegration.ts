/**
 * Google Sheets Integration Handler
 * Handles /sheets slash command for querying Google Sheets via SSE streaming
 */

import { v4 } from 'uuid';
import { Constants, dataService } from 'librechat-data-provider';
import type {
  TMessage,
  TConversation,
  TEndpointOption,
  TSheetsIntegrationsResponse,
} from 'librechat-data-provider';
import type { MutableRefObject } from 'react';
import type { SetterOrUpdater } from 'recoil';
import type { LocalizeFunction } from '~/common';
import { getRequestError, getRequestErrorText, getStreamError } from '~/utils/integrationErrors';
import { logger } from '~/utils';

export interface SheetsIntegrationParams {
  text: string;
  token: string;
  immutableConversation: TConversation | null;
  latestMessage: TMessage | null;
  getMessages: () => TMessage[] | undefined;
  setMessages: (messages: TMessage[]) => void;
  setLatestMessage?: SetterOrUpdater<TMessage | null>;
  getSender: (endpointOption: TEndpointOption) => string;
  setIsSubmitting: (isSubmitting: boolean) => void;
  setShowStopButton: (show: boolean) => void;
  shouldCancelStreamRef: MutableRefObject<boolean>;
  isSSEStreamingRef: MutableRefObject<boolean>;
  sheetsAbortControllerRef: MutableRefObject<AbortController | null>;
  simulateStream: (text: string, baseMsg: TMessage) => Promise<void>;
  localize: LocalizeFunction;
}

export async function handleSheetsIntegration(params: SheetsIntegrationParams): Promise<void> {
  const {
    text,
    token,
    immutableConversation,
    latestMessage,
    getMessages,
    setMessages,
    setLatestMessage,
    getSender,
    setIsSubmitting,
    setShowStopButton,
    shouldCancelStreamRef,
    isSSEStreamingRef,
    sheetsAbortControllerRef,
    simulateStream,
    localize,
  } = params;

  setIsSubmitting(true);
  setShowStopButton(true);
  shouldCancelStreamRef.current = false;

  const abortController = new AbortController();
  sheetsAbortControllerRef.current = abortController;
  const timeoutId = setTimeout(() => abortController.abort(), 130000);
  const userMsgId = v4();
  const assistantMsgId = v4();

  try {
    const parts = text.trim().split(/\s+/);
    let integrationId: string | null = null;
    let queryText = '';

    const currentMessages = getMessages() ?? [];
    const parentMsgId = latestMessage?.messageId ?? Constants.NO_PARENT;

    const userMsg: TMessage = {
      text,
      sender: 'User',
      isCreatedByUser: true,
      messageId: userMsgId,
      parentMessageId: parentMsgId,
    } as TMessage;

    const responseSender = getSender({
      model: immutableConversation?.model,
      endpoint: immutableConversation?.endpoint ?? null,
    });
    const loadingMsg: TMessage = {
      text: '',
      sender: responseSender,
      isCreatedByUser: false,
      messageId: assistantMsgId,
      parentMessageId: userMsgId,
      model: immutableConversation?.model,
      iconURL: immutableConversation?.iconURL,
      endpoint: immutableConversation?.endpoint ?? 'sheets',
      integrationType: 'sheets',
    } as TMessage;

    // Save integration type for persistence
    const conversationId = immutableConversation?.conversationId;
    if (conversationId) {
      try {
        // Always set localStorage (acts as immediate cache and handles new conversations)
        localStorage.setItem(`integration_type_${conversationId}`, 'sheets');

        // For existing conversations, also update MongoDB
        if (conversationId !== 'new') {
          await dataService.updateConversation({
            conversationId,
            title: immutableConversation?.title || 'New Chat',
            integrationType: 'sheets',
          });
        }
      } catch (e) {
        // Silently fail if update fails
        console.error('Failed to update conversation integration type:', e);
      }
    }

    if (parts.length === 1) {
      const errorMsg: TMessage = {
        text: localize('com_ui_integration_usage', { 0: '/sheets', 1: 'Google Sheets' }),
        sender: responseSender,
        isCreatedByUser: false,
        messageId: v4(),
        parentMessageId: userMsgId,
        model: immutableConversation?.model,
        iconURL: immutableConversation?.iconURL,
      } as TMessage;
      setMessages([...currentMessages, userMsg, errorMsg]);
      if (setLatestMessage) {
        setLatestMessage(errorMsg);
      }
      setIsSubmitting(false);
      setShowStopButton(false);
      return;
    }

    let listRes: TSheetsIntegrationsResponse;
    try {
      listRes = await Promise.race([
        dataService.sheetsList(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(localize('com_ui_integration_list_timeout'))), 10000),
        ),
      ]);
    } catch (listErr: any) {
      const errorMsg: TMessage = {
        ...loadingMsg,
        parentMessageId: userMsgId,
        text: localize('com_ui_integration_list_failed', {
          0: 'Google Sheets',
          1: listErr?.message || localize('com_ui_integration_network_error'),
        }),
        model: undefined,
      };
      setMessages([...currentMessages, userMsg, errorMsg]);
      if (setLatestMessage) {
        setLatestMessage(errorMsg);
      }
      setIsSubmitting(false);
      setShowStopButton(false);
      return;
    }

    const integrations = listRes.integrations ?? [];

    if (integrations.length === 0) {
      const errorMsg: TMessage = {
        ...loadingMsg,
        parentMessageId: userMsgId,
        text: localize('com_ui_integration_no_connection', { 0: 'Google Sheets' }),
        model: undefined,
      };
      setMessages([...currentMessages, userMsg, errorMsg]);
      if (setLatestMessage) {
        setLatestMessage(errorMsg);
      }
      setIsSubmitting(false);
      setShowStopButton(false);
      return;
    }

    const firstArg = parts[1];
    const foundIntegration = integrations.find((i: any) => i.id === firstArg);

    if (foundIntegration) {
      integrationId = firstArg;
      queryText = parts.slice(2).join(' ');
    } else {
      integrationId = integrations[0].id;
      queryText = parts.slice(1).join(' ');
    }

    if (!queryText.trim()) {
      queryText = 'Show first 10 rows';
    }

    setMessages([...currentMessages, userMsg, loadingMsg]);
    if (setLatestMessage) {
      setLatestMessage(loadingMsg);
    }

    const sheetsPayload: any = { query: queryText };
    sheetsPayload.modelName = immutableConversation?.model;
    sheetsPayload.endpoint = immutableConversation?.endpoint;

    try {
      const queryParams = new URLSearchParams({
        query: queryText,
        ...(sheetsPayload.modelName && { modelName: sheetsPayload.modelName }),
        ...(sheetsPayload.endpoint && { endpoint: sheetsPayload.endpoint }),
        ...(immutableConversation?.agent_id && { agent_id: immutableConversation.agent_id }),
        ...(immutableConversation?.conversationId &&
          immutableConversation.conversationId !== Constants.NEW_CONVO && {
            conversationId: immutableConversation.conversationId,
          }),
      });

      const sseUrl = dataService.sheetsQuerySSEUrl(integrationId, queryParams);
      let finalResults: any = null;
      /** An error the stream reported in place of results, such as an exhausted balance. */
      let streamError: Error | undefined;

      isSSEStreamingRef.current = true;

      const response = (await Promise.race([
        fetch(sseUrl, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'text/event-stream',
          },
          signal: abortController.signal,
        }),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Sheets query timeout after 125 seconds')), 125000),
        ),
      ])) as Response;

      if (!response.ok) {
        throw await getRequestError(
          response,
          localize('com_ui_integration_request_failed', {
            0: 'Sheets',
            1: response.status,
            2: response.statusText,
          }),
        );
      }

      const reader = response.body?.getReader();
      if (!reader) {
        throw new Error(localize('com_ui_integration_no_response_body', { 0: 'Sheets' }));
      }

      const decoder = new TextDecoder();
      let buffer = '';
      let persistentRawData: any = null;

      try {
        while (true) {
          const { done, value } = await reader.read();

          if (value) {
            buffer += decoder.decode(value, { stream: true });
          }

          const lines = buffer.split('\n');
          buffer = lines.pop() || '';

          for (const line of lines) {
            if (line.startsWith('data: ')) {
              try {
                const data = JSON.parse(line.slice(6));
                streamError =
                  getStreamError(data, localize('com_ui_integration_reconnect')) ?? streamError;

                if (data.rawData) {
                  persistentRawData = { ...data.rawData, type: 'sheets' };
                }

                if (data.steps || persistentRawData) {
                  const currentMessages = getMessages() ?? [];
                  const existingMsg =
                    currentMessages.find((m) => m.messageId === assistantMsgId) || loadingMsg;

                  const updatedLoadingMsg: TMessage = {
                    ...existingMsg,
                    realTimeSteps: data.steps || existingMsg.realTimeSteps,
                    metadata: {
                      ...(existingMsg.metadata ?? {}),
                      ...(persistentRawData ? { rawData: persistentRawData } : {}),
                    },
                  };
                  const updatedMessages = currentMessages.map((msg) =>
                    msg.messageId === assistantMsgId ? updatedLoadingMsg : msg,
                  );
                  setMessages(updatedMessages);
                  if (setLatestMessage) {
                    setLatestMessage(updatedLoadingMsg);
                  }
                }

                if (data.complete) {
                  if (data.error) {
                    throw new Error(data.error);
                  }
                  if (data.results) {
                    finalResults = data.results;
                  }
                }
              } catch (parseErr) {
                logger.error('[Sheets SSE] Failed to parse event data:', parseErr);
              }
            }
          }

          if (done) break;
          if (finalResults) break;
        }
      } catch (streamErr) {
        logger.error('[Sheets SSE] Stream error:', streamErr);
        throw streamErr;
      } finally {
        reader.cancel();
        isSSEStreamingRef.current = false;
      }

      if (!finalResults) {
        throw streamError ?? new Error(localize('com_ui_integration_reconnect'));
      }

      let formattedText = '';
      if (finalResults?.answer) {
        formattedText += finalResults.answer;
      } else if (finalResults?.response?.analysis) {
        formattedText += finalResults.response.analysis;
      } else {
        formattedText +=
          `**${localize('com_ui_integration_analysis_prefix')}**\n\`\`\`json\n` +
          JSON.stringify(finalResults, null, 2) +
          '\n```';
      }

      const currentMessages = getMessages() ?? [];
      const currentMsg = currentMessages.find((m) => m.messageId === assistantMsgId) || loadingMsg;

      const assistantMsg: TMessage = {
        ...currentMsg,
        text: '',
        metadata: {
          ...(currentMsg.metadata ?? {}),
          reason: finalResults?.reason || '',
          success: finalResults?.success ?? true,
          thinking: finalResults?.thinking || '',
        },
      };
      await simulateStream(formattedText, assistantMsg);
    } catch (queryErr: any) {
      clearTimeout(timeoutId);
      isSSEStreamingRef.current = false;
      const currentMessages = getMessages() ?? [];

      const isUserAbort =
        shouldCancelStreamRef.current ||
        queryErr.code === 'ERR_CANCELED' ||
        queryErr.name === 'CanceledError' ||
        queryErr.message?.includes('cancel');

      let errorText = localize('com_ui_integration_error', {
        0: queryErr.response?.data?.message || queryErr.message,
      });
      const requestErrorText = getRequestErrorText(queryErr.response, localize);

      if (queryErr.response?.data?.code === 'TOKEN_EXPIRED') {
        errorText = localize('com_ui_integration_auth_expired', { 0: 'Google Sheets' });
      } else if (requestErrorText != null) {
        errorText = requestErrorText;
      } else if (
        queryErr.response?.data?.code === 'QUERY_TIMEOUT' ||
        queryErr.message?.includes('timeout')
      ) {
        errorText = localize('com_ui_integration_query_too_long', { 0: 'Sheets' });
      } else if (queryErr.code === 'ECONNABORTED' || queryErr.message?.includes('AbortError')) {
        errorText = localize('com_ui_integration_query_cancelled', { 0: 'Sheets' });
      } else if (isUserAbort) {
        const existingMsg =
          currentMessages.find((msg) => msg.messageId === assistantMsgId) || loadingMsg;

        const cancelledMsg: TMessage = {
          ...existingMsg,
          finish_reason: 'cancel',
          text: existingMsg.text || localize('com_ui_integration_stopped'),
        };

        const updatedMessages = currentMessages.map((msg) =>
          msg.messageId === assistantMsgId ? cancelledMsg : msg,
        );

        setMessages(updatedMessages);
        if (setLatestMessage) {
          setLatestMessage(cancelledMsg);
        }
        sheetsAbortControllerRef.current = null;
        setIsSubmitting(false);
        setShowStopButton(false);
        return;
      }

      const errorMsg: TMessage = {
        text: errorText,
        sender: responseSender,
        isCreatedByUser: false,
        messageId: assistantMsgId,
        model: immutableConversation?.model,
        iconURL: immutableConversation?.iconURL,
        parentMessageId: userMsgId,
      } as TMessage;

      const messagesWithoutLoading = currentMessages.filter(
        (msg) => msg.messageId !== assistantMsgId,
      );
      setMessages([...messagesWithoutLoading, errorMsg]);
      if (setLatestMessage) {
        setLatestMessage(errorMsg);
      }
      setIsSubmitting(false);
      setShowStopButton(false);
      return;
    }
  } catch (err: any) {
    if (shouldCancelStreamRef.current) {
      return;
    }

    const currentMessages = getMessages() ?? [];
    const responseSender = getSender({
      model: immutableConversation?.model,
      endpoint: immutableConversation?.endpoint ?? null,
    });

    let errorText = localize('com_ui_integration_error', { 0: err.message });
    if (err.code === 'ECONNABORTED' || err.message?.includes('AbortError')) {
      errorText = localize('com_ui_integration_query_cancelled_reconnect', { 0: 'Sheets' });
    }

    const errorMsg: TMessage = {
      text: errorText,
      sender: responseSender,
      isCreatedByUser: false,
      messageId: v4(),
      model: immutableConversation?.model,
      iconURL: immutableConversation?.iconURL,
      parentMessageId: latestMessage?.messageId ?? Constants.NO_PARENT,
    } as TMessage;
    setMessages([...currentMessages, errorMsg]);
  } finally {
    clearTimeout(timeoutId);
    abortController.abort();
    sheetsAbortControllerRef.current = null;
    shouldCancelStreamRef.current = false;
    setIsSubmitting(false);
    setShowStopButton(false);
  }
}
