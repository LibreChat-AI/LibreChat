import { useCallback } from 'react';
import { useRecoilValue } from 'recoil';
import { useQuery } from '@tanstack/react-query';
import { findInBranch, getAppendParentMessageId } from '@librechat/chat';
import {
  Constants,
  QueryKeys,
  EToolResources,
  isAgentsEndpoint,
  hasToolResourceDestination,
} from 'librechat-data-provider';
import type { TFile, TMessage } from 'librechat-data-provider';
import { useFileExclusionQuery, useGetStartupConfig, useProjectQuery } from '~/data-provider';
import { useChatContext, useFileMapContext } from '~/Providers';
import { ephemeralAgentByConvoId } from '~/store';

/**
 * Whether the next message gets File Search though nobody chose: the server's rule
 * (`createFileSearch`), read off what the page has loaded. It asks for nothing itself.
 */
export default function useSearchableFiles(): boolean {
  const { files, conversation, latestMessageId } = useChatContext();
  const conversationId = conversation?.conversationId || Constants.NEW_CONVO;
  const choice = useRecoilValue(ephemeralAgentByConvoId(conversationId))?.file_search;
  const { data: startupConfig } = useGetStartupConfig();
  const fileMap = useFileMapContext();
  const { data: project } = useProjectQuery(conversation?.chatProjectId, { enabled: false });
  const { data: exclusion } = useFileExclusionQuery(conversationId, { enabled: false });
  const undecided =
    choice === undefined &&
    startupConfig?.fileSearchOffered === true &&
    conversation?.endpoint != null &&
    !isAgentsEndpoint(conversation.endpoint);

  const isSearchable = useCallback(
    (ref: Partial<TFile>) =>
      ref.file_id != null &&
      exclusion?.excludedFiles.includes(ref.file_id) !== true &&
      hasToolResourceDestination(fileMap?.[ref.file_id] ?? ref, EToolResources.file_search),
    [fileMap, exclusion?.excludedFiles],
  );
  const select = useCallback(
    (messages: TMessage[]): boolean => {
      const latestMessage = messages.find(({ messageId }) => messageId === latestMessageId) ?? null;
      const parentId = getAppendParentMessageId({ latestMessage, currentMessages: messages });
      const carries = (message: TMessage) => message.files?.some(isSearchable) || undefined;
      return undecided && findInBranch(messages, parentId, carries) === true;
    },
    [undecided, isSearchable, latestMessageId],
  );
  const { data: inBranch = false } = useQuery<TMessage[], unknown, boolean>({
    queryKey: [QueryKeys.messages, conversationId],
    enabled: false,
    select,
  });
  return (
    undecided &&
    (inBranch || !!project?.file_ids?.length || [...(files?.values() ?? [])].some(isSearchable))
  );
}
