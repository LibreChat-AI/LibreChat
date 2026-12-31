import { CopyPlus } from 'lucide-react';
import { useToastContext, TooltipAnchor, Button } from '@librechat/client';
import { useDuplicateAgentMutation } from '~/data-provider';
import { isEphemeralAgent } from '~/common';
import { useLocalize } from '~/hooks';

/** Copies an agent and reports the outcome, for any control that offers it. */
export function useDuplicateAgent() {
  const localize = useLocalize();
  const { showToast } = useToastContext();

  return useDuplicateAgentMutation({
    onSuccess: ({ instructionsPromptOmitted }) => {
      if (instructionsPromptOmitted) {
        showToast({
          message: localize('com_ui_agent_duplicated_without_prompt'),
          status: 'warning',
          duration: 10000,
        });
        return;
      }
      showToast({
        message: localize('com_ui_agent_duplicated'),
        status: 'success',
      });
    },
    onError: (error) => {
      console.error(error);
      showToast({
        message: localize('com_ui_agent_duplicate_error'),
        status: 'error',
      });
    },
  });
}

export default function DuplicateAgent({ agent_id }: { agent_id: string }) {
  const localize = useLocalize();
  const duplicateAgent = useDuplicateAgent();

  if (isEphemeralAgent(agent_id)) {
    return null;
  }

  const handleDuplicate = () => {
    duplicateAgent.mutate({ agent_id });
  };

  return (
    <TooltipAnchor
      description={localize('com_ui_duplicate_agent')}
      side="top"
      render={
        <Button
          size="icon-theme"
          variant="outline"
          aria-label={localize('com_ui_duplicate_agent')}
          type="button"
          onClick={handleDuplicate}
        >
          <div className="text-text-primary flex w-full items-center justify-center gap-2">
            <CopyPlus className="size-4" />
          </div>
        </Button>
      }
    />
  );
}
