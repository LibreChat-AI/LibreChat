import { useAtomValue, useSetAtom } from 'jotai';
import { useQuery } from '@tanstack/react-query';
import { dataService, QueryKeys } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks/useLocalize';
import { activePlayground, playgroundSession, exitPlayground } from './state';

export function usePlaygroundState(conversationId: string | null | undefined, enabled: boolean) {
  return useQuery({
    queryKey: [QueryKeys.playground, conversationId],
    queryFn: () => dataService.getPlayground(conversationId!),
    enabled: !!conversationId && enabled,
    retry: false,
  });
}

export function usePlayground(conversationId: string, offered: boolean, open: boolean) {
  const active = useAtomValue(activePlayground) === conversationId;
  const setSession = useSetAtom(playgroundSession);
  const exit = useSetAtom(exitPlayground);
  const { data, isFetching, isError } = usePlaygroundState(
    conversationId,
    offered && (open || active),
  );
  return {
    active,
    pending: offered && data == null && isFetching && !isError,
    offered:
      offered &&
      data != null &&
      !isError &&
      (!data.reason || data.reason === 'conversation_busy' || active),
    disabled: !active && (isFetching || !!data?.reason),
    toggle: () => {
      if (active) exit();
      else if (offered && data && !data.reason && !isFetching && !isError)
        setSession({ conversationId });
    },
  };
}

const reasons = new Map<string, TranslationKeys>([
  ['playground_stale', 'com_ui_playground_stale'],
  ['conversation_busy', 'com_ui_playground_busy'],
  ['compaction_history_locked', 'com_ui_playground_compacted'],
  ['assistants_history_locked', 'com_ui_conversation_read_only'],
  ['agent_history_locked', 'com_ui_delete_message_agent_thread'],
]);

export function playgroundReason(code = ''): TranslationKeys {
  return reasons.get(code) ?? 'com_ui_save_message_error';
}
