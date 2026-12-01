import { useLocation, useNavigate } from 'react-router-dom';
import { useWorkspace } from '~/components/Workspace/presentation';
import { promptHref } from '../utils/links';
import PromptDialog from './PromptDialog';

interface CreatePromptDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** The dialog that makes a prompt: the prompt dialog in its new mode, which opens the new
 *  prompt once it is created. */
export default function CreatePromptDialog({ open, onOpenChange }: CreatePromptDialogProps) {
  const navigate = useNavigate();
  const { search } = useLocation();
  const workspace = useWorkspace();

  if (!open) {
    return null;
  }
  return (
    <PromptDialog
      onClose={() => onOpenChange(false)}
      onCreated={(groupId) => {
        onOpenChange(false);
        navigate(promptHref(workspace, groupId, search), { replace: !workspace });
      }}
    />
  );
}
