import { memo } from 'react';
import { useFormContext } from 'react-hook-form';
import { useRecoilValue, useSetRecoilState } from 'recoil';
import { resolveStatefulCodeEnvironment } from 'librechat-data-provider';
import {
  Label,
  Button,
  OGDialog,
  TrashIcon,
  useToastContext,
  OGDialogTrigger,
  TooltipAnchor,
  OGDialogTemplate,
} from '@librechat/client';
import type { Agent, AgentCreateParams } from 'librechat-data-provider';
import type { UseMutationResult } from '@tanstack/react-query';
import { useAuthContext, useGetAgentsConfig, useLocalize } from '~/hooks';
import { logger, getDefaultAgentFormValues } from '~/utils';
import { useDeleteAgentMutation } from '~/data-provider';
import { isEphemeralAgent } from '~/common';
import store from '~/store';

type DeleteAgentProps = {
  agent_id: string;
  setCurrentAgentId: React.Dispatch<React.SetStateAction<string | undefined>>;
  createMutation: UseMutationResult<Agent, Error, AgentCreateParams>;
  /** Runs once the agent is gone, for a host that leaves the editor instead of opening
   *  the next agent in it. */
  onDeleted?: () => void;
};

function useDeleteAgent({
  setCurrentAgentId,
  createMutation,
  onDeleted,
}: Omit<DeleteAgentProps, 'agent_id'>) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const { agentsConfig } = useGetAgentsConfig();
  const { reset, getValues } = useFormContext();
  const { showToast } = useToastContext();
  const setConversation = useSetRecoilState(store.conversationByIndex(0));
  const conversationAgentId = useRecoilValue(store.conversationAgentIdByIndex(0));

  const deleteAgent = useDeleteAgentMutation({
    onSuccess: (_, vars, context) => {
      const updatedList = context as Agent[] | undefined;
      if (!updatedList) {
        return;
      }

      showToast({
        message: localize('com_ui_agent_deleted'),
        status: 'success',
      });
      /* Edits of a deleted agent have nowhere to go, so the move on does not ask about them.
         Another agent opened meanwhile stays open, with its edits. */
      const isOpen = getValues('id') === vars.agent_id;
      if (isOpen) {
        reset();
      }

      if (createMutation.data?.id ?? '') {
        logger.log('agents', 'resetting createMutation');
        createMutation.reset();
      }

      if (onDeleted) {
        if (isOpen) {
          onDeleted();
        }
        return;
      }

      const firstAgent = updatedList[0] as Agent | undefined;
      if (!firstAgent) {
        setCurrentAgentId(undefined);
        reset(
          getDefaultAgentFormValues(
            resolveStatefulCodeEnvironment(
              user?.personalization?.statefulCodeEnvironment ?? 'user',
              agentsConfig?.statefulCodeSessions?.allowedEnvironments,
            ) ?? 'user',
          ),
        );
        setConversation((prev) => (prev ? { ...prev, agent_id: '' } : prev));
        return;
      }

      if (vars.agent_id === conversationAgentId) {
        setConversation((prev) => (prev ? { ...prev, model: '', agent_id: firstAgent.id } : prev));
        return;
      }

      if (!isOpen) {
        return;
      }

      const currentAgent = updatedList.find((agent) => agent.id === conversationAgentId);

      if (currentAgent) {
        setCurrentAgentId(currentAgent.id);
      }

      setCurrentAgentId(firstAgent.id);
    },
    onError: (error) => {
      console.error(error);
      showToast({
        message: localize('com_ui_agent_delete_error'),
        status: 'error',
      });
    },
  });

  return deleteAgent;
}

function DeleteTemplate({ onConfirm }: { onConfirm: () => void }) {
  const localize = useLocalize();
  return (
    <OGDialogTemplate
      title={localize('com_ui_delete_agent')}
      className="max-w-[28.125rem]"
      main={
        <>
          <div className="flex w-full flex-col items-center gap-2">
            <div className="grid w-full items-center gap-2">
              <Label htmlFor="delete-agent" className="text-start text-sm font-medium">
                {localize('com_ui_delete_agent_confirm')} {localize('com_ui_delete_agent_files')}
              </Label>
            </div>
          </div>
        </>
      }
      selection={{
        selectHandler: onConfirm,
        selectClasses:
          'bg-surface-destructive hover:bg-surface-destructive-hover text-text-on-status',
        selectText: localize('com_ui_delete'),
      }}
    />
  );
}

/** The same confirmation, opened by something other than its own button, such as a menu
 *  item. Focus returns to `triggerRef` when it closes. */
export function DeleteAgentDialog({
  open,
  onOpenChange,
  triggerRef,
  agent_id,
  ...rest
}: DeleteAgentProps & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef?: React.RefObject<HTMLElement | null>;
}) {
  const deleteAgent = useDeleteAgent(rest);
  if (isEphemeralAgent(agent_id)) {
    return null;
  }
  return (
    <OGDialog open={open} onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <DeleteTemplate onConfirm={() => deleteAgent.mutate({ agent_id })} />
    </OGDialog>
  );
}

function DeleteButton({ agent_id, ...rest }: DeleteAgentProps) {
  const localize = useLocalize();
  const deleteAgent = useDeleteAgent(rest);

  if (isEphemeralAgent(agent_id)) {
    return null;
  }

  return (
    <OGDialog>
      <OGDialogTrigger asChild>
        <TooltipAnchor
          description={localize('com_ui_delete_agent')}
          render={
            <Button
              size="icon-theme"
              variant="outline"
              aria-label={localize('com_ui_delete_agent')}
              type="button"
            >
              <div className="text-text-destructive flex w-full items-center justify-center gap-2">
                <TrashIcon />
              </div>
            </Button>
          }
        />
      </OGDialogTrigger>
      <DeleteTemplate onConfirm={() => deleteAgent.mutate({ agent_id })} />
    </OGDialog>
  );
}

const MemoizedDeleteButton = memo(
  DeleteButton,
  (prevProps, nextProps) =>
    prevProps.agent_id === nextProps.agent_id &&
    prevProps.setCurrentAgentId === nextProps.setCurrentAgentId &&
    prevProps.createMutation.data?.id === nextProps.createMutation.data?.id &&
    prevProps.createMutation.isLoading === nextProps.createMutation.isLoading,
);
MemoizedDeleteButton.displayName = 'DeleteButton';

export default MemoizedDeleteButton;
