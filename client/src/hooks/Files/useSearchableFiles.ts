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
import useFileSearchAccess from './useFileSearchAccess';
import { ephemeralAgentByConvoId } from '~/store';

const NO_FILES: string[] = [];

/**
 * Whether the next message gets File Search though nobody chose: the server's rule
 * (`createFileSearch`), read off what the page has loaded. Only the files that the chat leaves out
 * are asked for, and only where they decide.
 */
export default function useSearchableFiles(): boolean {
  const { files, conversation, latestMessageId } = useChatContext();
  const conversationId = conversation?.conversationId || Constants.NEW_CONVO;
  const choice = useRecoilValue(ephemeralAgentByConvoId(conversationId))?.file_search;
  const { data: startupConfig } = useGetStartupConfig();
  const fileMap = useFileMapContext();
  const permitted = useFileSearchAccess(conversation?.agent_id, conversation?.spec);
  const { data: project } = useProjectQuery(conversation?.chatProjectId, { enabled: false });
  const undecided =
    permitted &&
    choice === undefined &&
    startupConfig?.fileSearchOffered === true &&
    conversation?.endpoint != null &&
    !isAgentsEndpoint(conversation.endpoint);

  const isSearchable = useCallback(
    (ref: Partial<TFile>) =>
      ref.file_id != null &&
      hasToolResourceDestination(fileMap?.[ref.file_id] ?? ref, EToolResources.file_search),
    [fileMap],
  );
  const select = useCallback(
    (messages: TMessage[]): string[] => {
      if (!undecided) return NO_FILES;
      const latestMessage = messages.find(({ messageId }) => messageId === latestMessageId) ?? null;
      const parentId = getAppendParentMessageId({ latestMessage, currentMessages: messages });
      const ids: string[] = [];
      findInBranch(messages, parentId, ({ files: carried }) => {
        for (const file of carried ?? []) {
          if (file.file_id && isSearchable(file)) ids.push(file.file_id);
        }
        return undefined;
      });
      return ids;
    },
    [undecided, isSearchable, latestMessageId],
  );
  const { data: inBranch = NO_FILES } = useQuery<TMessage[], unknown, string[]>({
    queryKey: [QueryKeys.messages, conversationId],
    enabled: false,
    select,
  });
  const inProject = !!project?.file_ids?.length;
  const attached = [...(files?.values() ?? [])].filter(isSearchable);
  const found = undecided && (inBranch.length > 0 || attached.length > 0);
  const { data: exclusion } = useFileExclusionQuery(conversationId, {
    enabled: found && !inProject,
  });
  const isIncluded = (id: string) => exclusion?.excludedFiles.includes(id) !== true;
  return (
    undecided &&
    (inProject || inBranch.some(isIncluded) || attached.some(({ file_id }) => isIncluded(file_id)))
  );
}
