import { useToastContext } from '@librechat/client';
import { CodeWorkspaceMenu as WorkspaceMenu } from '@librechat/chat/components';
import type { CodeWorkspaceSelection, TConversation } from 'librechat-data-provider';
import type { WorkspaceMachineQuery } from '@librechat/chat/components';
import type { SetterOrUpdater } from 'recoil';
import type { CodeWorkspaceResult, TranslationKeys } from '~/hooks';
import {
  useCodeWorkspaceRefresh,
  useWorkspaceAlternative,
  useMoveConversationCodeEnvironmentMutation,
  useReconcileConversationCodeEnvironmentMutation,
} from '~/data-provider';
import { codeWorkspaceErrorKeys, getCodeWorkspaceErrorReason, getResponseStatus } from '~/utils';
import { useLocalize } from '~/hooks';

/** Conflicts refresh the decision; definitive rejections keep their specific explanation. */
function transitionErrorKey(error: unknown): TranslationKeys {
  const reason = getCodeWorkspaceErrorReason(error);
  if (reason === 'locked') return 'com_ui_code_workspace_move_stale';
  if (reason != null) return codeWorkspaceErrorKeys[reason];
  if (getResponseStatus(error) === 409) return 'com_ui_code_workspace_move_busy';
  return 'com_ui_code_workspace_move_error';
}

function useMachineStatus(id: string | null, enabled: boolean): WorkspaceMachineQuery {
  const query = useWorkspaceAlternative(id ?? '', enabled && id != null);
  return {
    data: query.isError ? undefined : query.data,
    isLoading: query.isLoading,
    isFetching: query.isFetching,
    error: query.error,
    refetch: () => {
      void query.refetch({ cancelRefetch: false });
    },
  };
}

export default function CodeWorkspaceMenu({
  setConversation,
  workspace,
  disabled,
  session,
  named,
  header,
  factsOnly,
  inspectOnly,
}: {
  setConversation: SetterOrUpdater<TConversation | null>;
  workspace: CodeWorkspaceResult;
  disabled: boolean;
  session?: CodeWorkspaceSelection[];
  named?: boolean;
  header?: boolean;
  factsOnly?: boolean;
  inspectOnly?: boolean;
}) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const moveMutation = useMoveConversationCodeEnvironmentMutation(setConversation);
  const reconcileMutation = useReconcileConversationCodeEnvironmentMutation(setConversation);
  const { refresh, discover, isRefreshing } = useCodeWorkspaceRefresh();
  return (
    <WorkspaceMenu
      setConversation={setConversation}
      workspace={workspace}
      session={session}
      named={named}
      header={header}
      factsOnly={factsOnly}
      discover={discover}
      inspectOnly={inspectOnly}
      disabled={disabled}
      localize={(phraseKey, options) => localize(phraseKey as TranslationKeys, options)}
      showToast={showToast}
      refresh={refresh}
      isRefreshing={isRefreshing}
      movePending={moveMutation.isLoading}
      reconcilePending={reconcileMutation.isLoading}
      applyMove={(request, handlers) => moveMutation.mutate(request, handlers)}
      reconcile={(request) => reconcileMutation.mutate(request)}
      useMachineStatus={useMachineStatus}
      moveErrorMessage={(error) => localize(transitionErrorKey(error))}
    />
  );
}
