import { Plus } from 'lucide-react';
import { Button, TooltipAnchor } from '@librechat/client';
import { useLocation, useNavigate } from 'react-router-dom';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import { useWorkspace } from '~/components/Workspace/presentation';
import { NEW_PROMPT, promptHref } from '../utils/links';
import { useHasAccess, useLocalize } from '~/hooks';

export default function CreatePromptButton() {
  const localize = useLocalize();
  const navigate = useNavigate();
  const { search } = useLocation();
  const workspace = useWorkspace();
  const hasCreateAccess = useHasAccess({
    permissionType: PermissionTypes.PROMPTS,
    permission: Permissions.CREATE,
  });

  if (!hasCreateAccess) {
    return null;
  }

  return (
    <TooltipAnchor
      description={localize('com_ui_create_prompt')}
      side="bottom"
      render={
        <Button
          variant="ghost"
          size="icon"
          className="size-8 shrink-0"
          aria-label={localize('com_ui_create_prompt')}
          onClick={() =>
            navigate(promptHref(workspace, NEW_PROMPT, search), { replace: !workspace })
          }
        >
          <Plus className="size-4" aria-hidden="true" />
        </Button>
      }
    />
  );
}
