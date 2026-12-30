import { useCallback } from 'react';
import { useParams } from 'react-router-dom';
import { useToastContext } from '@librechat/client';
import { useQueryClient } from '@tanstack/react-query';
import {
  buildTree,
  isRetiredEndpoint,
  getDefaultParamsEndpoint,
  Constants,
  dataService,
  QueryKeys,
} from 'librechat-data-provider';
import type { TConversation, TEndpointsConfig, TMessage, TPreset } from 'librechat-data-provider';
import type { QueryClient } from '@tanstack/react-query';
import {
  ScreenshotLimitError,
  ScreenshotTargetError,
  useScreenshot,
} from '~/hooks/ScreenshotContext';
import useBuildMessageTree from '~/hooks/Messages/useBuildMessageTree';
import { formatMessageCSVText, formatMessageText } from './format';
import { isUnacknowledgedUserMessage } from '~/utils/messages';
import { importWithRecovery } from '~/lib/assets/lazy';
import { NotificationSeverity } from '~/common';
import { cleanupPreset } from '~/utils';
import { useLocalize } from '~/hooks';

type ExportValues = {
  fieldName: string;
  fieldValues: string[];
};
type ExportEntries = ExportValues[];

/** A historical export is a snapshot, not a runnable preset. */
function exportOptions(
  conversation: TConversation | null,
  queryClient: QueryClient,
): Record<string, unknown> {
  if (
    !conversation ||
    (!isRetiredEndpoint(conversation.endpoint) && !isRetiredEndpoint(conversation.endpointType))
  ) {
    const endpointsConfig = queryClient.getQueryData<TEndpointsConfig>([QueryKeys.endpoints]);
    return cleanupPreset({
      preset: conversation as TPreset,
      defaultParamsEndpoint: getDefaultParamsEndpoint(endpointsConfig, conversation?.endpoint),
    });
  }

  // Do not serialize the entire record: only include user-visible endpoint options.
  const {
    endpoint,
    endpointType,
    title,
    model,
    instructions,
    promptPrefix,
    artifacts,
    iconURL,
    greeting,
    spec,
    chatProjectId,
  } = conversation;
  return Object.fromEntries(
    Object.entries({
      endpoint,
      endpointType,
      title,
      model,
      instructions,
      promptPrefix,
      artifacts,
      iconURL,
      greeting,
      spec,
      chatProjectId,
    }).filter(([, value]) => value !== undefined),
  );
}

/** Export and download helpers load on first use, since most sessions never export. */
const loadDownload = () => importWithRecovery(() => import('downloadjs')).then((m) => m.default);
const loadExportFromJSON = () =>
  importWithRecovery(() => import('export-from-json')).then((m) => m.default);

export default function useExportConversation({
  conversation,
  filename,
  type,
  includeOptions,
  exportBranches,
  recursive,
}: {
  conversation: TConversation | null;
  filename: string;
  type: string;
  includeOptions: boolean | 'indeterminate';
  exportBranches: boolean | 'indeterminate';
  recursive: boolean | 'indeterminate';
}) {
  const queryClient = useQueryClient();
  const { showToast } = useToastContext();
  const { captureScreenshot, screenshotTargetRef } = useScreenshot();
  const buildMessageTree = useBuildMessageTree();
  const localize = useLocalize();

  const { conversationId: paramId } = useParams();

  const screenshotConversationId =
    paramId === 'new' ? paramId : (conversation?.conversationId ?? paramId ?? '');
  const getCachedMessages = useCallback(() => {
    return (
      queryClient.getQueryData<TMessage[]>([QueryKeys.messages, screenshotConversationId]) ?? []
    );
  }, [screenshotConversationId, queryClient]);

  const getMessageTree = useCallback(async () => {
    const conversationId = conversation?.conversationId;
    if (
      !conversationId ||
      conversationId === Constants.NEW_CONVO ||
      conversationId === Constants.PENDING_CONVO ||
      conversationId === Constants.SEARCH
    ) {
      throw new Error('Conversation is unavailable for export');
    }
    const messages = await dataService.getMessagesByConvoId(conversationId);
    const dataTree = buildTree({ messages });
    return dataTree?.length === 0 ? null : (dataTree ?? null);
  }, [conversation?.conversationId]);

  const screenshotWouldExposePrivateText = () =>
    getCachedMessages().some(
      (message) => message.privacyRevision != null || isUnacknowledgedUserMessage(message),
    );

  const refuseUnsafeScreenshot = () => {
    if (!screenshotWouldExposePrivateText()) {
      return false;
    }
    showToast({
      message: localize('com_nav_export_screenshot_private_text'),
      severity: NotificationSeverity.ERROR,
      showIcon: true,
    });
    return true;
  };

  const exportScreenshot = async () => {
    if (refuseUnsafeScreenshot()) {
      return;
    }
    const target = screenshotTargetRef?.current;
    let data: Blob;
    try {
      data = await captureScreenshot(
        (node) =>
          node === target &&
          node.dataset.conversationId === screenshotConversationId &&
          !screenshotWouldExposePrivateText(),
      );
      if (
        !target?.isConnected ||
        screenshotTargetRef?.current !== target ||
        target.dataset.conversationId !== screenshotConversationId
      ) {
        throw new ScreenshotTargetError();
      }
    } catch (err) {
      if (refuseUnsafeScreenshot()) {
        return;
      }
      console.error('Failed to capture screenshot');
      showToast({
        message: localize(
          err instanceof ScreenshotLimitError
            ? 'com_nav_export_screenshot_too_large'
            : 'com_nav_export_screenshot_error',
        ),
        severity: NotificationSeverity.ERROR,
        showIcon: true,
      });
      return;
    }
    const download = await loadDownload();
    if (refuseUnsafeScreenshot()) {
      return;
    }
    download(data, `${filename}.png`, 'image/png');
  };

  const exportCSV = async () => {
    const data: Partial<TMessage>[] = [];

    const messages = await buildMessageTree({
      messageId: conversation?.conversationId,
      message: null,
      messages: await getMessageTree(),
      branches: Boolean(exportBranches),
      recursive: false,
    });

    if (Array.isArray(messages)) {
      for (const message of messages) {
        if (!message) {
          continue;
        }
        data.push({
          ...message,
          text: formatMessageCSVText({ message, localize }),
        });
      }
    } else if (messages) {
      data.push({
        ...messages,
        text: formatMessageCSVText({ message: messages, localize }),
      });
    }

    const exportFromJSON = await loadExportFromJSON();
    exportFromJSON({
      data: data,
      fileName: filename,
      extension: 'csv',
      exportType: exportFromJSON.types.csv,
      beforeTableEncode: (entries: ExportEntries | undefined) => [
        {
          fieldName: 'sender',
          fieldValues: entries?.find((e) => e.fieldName == 'sender')?.fieldValues ?? [],
        },
        {
          fieldName: 'text',
          fieldValues: entries?.find((e) => e.fieldName == 'text')?.fieldValues ?? [],
        },
        {
          fieldName: 'isCreatedByUser',
          fieldValues: entries?.find((e) => e.fieldName == 'isCreatedByUser')?.fieldValues ?? [],
        },
        {
          fieldName: 'error',
          fieldValues: entries?.find((e) => e.fieldName == 'error')?.fieldValues ?? [],
        },
        {
          fieldName: 'unfinished',
          fieldValues: entries?.find((e) => e.fieldName == 'unfinished')?.fieldValues ?? [],
        },
        {
          fieldName: 'messageId',
          fieldValues: entries?.find((e) => e.fieldName == 'messageId')?.fieldValues ?? [],
        },
        {
          fieldName: 'parentMessageId',
          fieldValues: entries?.find((e) => e.fieldName == 'parentMessageId')?.fieldValues ?? [],
        },
        {
          fieldName: 'createdAt',
          fieldValues: entries?.find((e) => e.fieldName == 'createdAt')?.fieldValues ?? [],
        },
      ],
    });
  };

  const exportMarkdown = async () => {
    let data =
      '# Conversation\n' +
      `- conversationId: ${conversation?.conversationId}\n` +
      `- endpoint: ${conversation?.endpoint}\n` +
      `- title: ${conversation?.title}\n` +
      `- exportAt: ${new Date().toISOString()}\n`;

    if (includeOptions === true) {
      data += '\n## Options\n';
      const options = exportOptions(conversation, queryClient);

      for (const key of Object.keys(options)) {
        data += `- ${key}: ${options[key]}\n`;
      }
    }

    const messages = await buildMessageTree({
      messageId: conversation?.conversationId,
      message: null,
      messages: await getMessageTree(),
      branches: false,
      recursive: false,
    });

    data += '\n## History\n';
    if (Array.isArray(messages)) {
      for (const message of messages) {
        data += `${formatMessageText({ message, format: 'md', localize })}\n`;
        if (message?.error) {
          data += '*(This is an error message)*\n';
        }
        if (message?.unfinished === true) {
          data += '*(This is an unfinished message)*\n';
        }
        data += '\n\n';
      }
    } else {
      data += `${formatMessageText({ message: messages, format: 'md', localize })}\n`;
      if (messages.error) {
        data += '*(This is an error message)*\n';
      }
      if (messages.unfinished === true) {
        data += '*(This is an unfinished message)*\n';
      }
    }

    const exportFromJSON = await loadExportFromJSON();
    exportFromJSON({
      data: data,
      fileName: filename,
      extension: 'md',
      exportType: exportFromJSON.types.txt,
    });
  };

  const exportText = async () => {
    let data =
      'Conversation\n' +
      '########################\n' +
      `conversationId: ${conversation?.conversationId}\n` +
      `endpoint: ${conversation?.endpoint}\n` +
      `title: ${conversation?.title}\n` +
      `exportAt: ${new Date().toISOString()}\n`;

    if (includeOptions === true) {
      data += '\nOptions\n########################\n';
      const options = exportOptions(conversation, queryClient);

      for (const key of Object.keys(options)) {
        data += `${key}: ${options[key]}\n`;
      }
    }

    const messages = await buildMessageTree({
      messageId: conversation?.conversationId,
      message: null,
      messages: await getMessageTree(),
      branches: false,
      recursive: false,
    });

    data += '\nHistory\n########################\n';
    if (Array.isArray(messages)) {
      for (const message of messages) {
        data += `${formatMessageText({ message, localize })}\n`;
        if (message?.error) {
          data += '(This is an error message)\n';
        }
        if (message?.unfinished === true) {
          data += '(This is an unfinished message)\n';
        }
        data += '\n\n';
      }
    } else {
      data += `${formatMessageText({ message: messages, localize })}\n`;
      if (messages.error) {
        data += '(This is an error message)\n';
      }
      if (messages.unfinished === true) {
        data += '(This is an unfinished message)\n';
      }
    }

    const exportFromJSON = await loadExportFromJSON();
    exportFromJSON({
      data: data,
      fileName: filename,
      extension: 'txt',
      exportType: exportFromJSON.types.txt,
    });
  };

  const exportJSON = async () => {
    const data = {
      conversationId: conversation?.conversationId,
      endpoint: conversation?.endpoint,
      title: conversation?.title,
      exportAt: new Date().toISOString(),
      branches: exportBranches,
      recursive: recursive,
    };

    if (includeOptions === true) {
      data['options'] = exportOptions(conversation, queryClient);
    }

    const messages = await buildMessageTree({
      messageId: conversation?.conversationId,
      message: null,
      messages: await getMessageTree(),
      branches: Boolean(exportBranches),
      recursive: Boolean(recursive),
    });

    if (recursive === true && !Array.isArray(messages)) {
      data['messagesTree'] = messages.children;
    } else {
      data['messages'] = messages;
    }

    /** Use JSON.stringify without indentation to minimize file size for deeply nested recursive exports */
    const jsonString = JSON.stringify(data);
    const blob = new Blob([jsonString], { type: 'application/json;charset=utf-8' });
    const download = await loadDownload();
    download(blob, `${filename}.json`, 'application/json');
  };

  const exportConversation = async () => {
    try {
      if (type === 'json') {
        await exportJSON();
      } else if (type == 'text') {
        await exportText();
      } else if (type == 'markdown') {
        await exportMarkdown();
      } else if (type == 'csv') {
        await exportCSV();
      } else if (type == 'screenshot') {
        await exportScreenshot();
      }
    } catch {
      showToast({
        message: localize('com_nav_export_unavailable'),
        severity: NotificationSeverity.ERROR,
        showIcon: true,
      });
    }
  };

  return { exportConversation };
}
