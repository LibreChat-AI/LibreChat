import { useSearchParams } from 'react-router-dom';
import type { AgentForm } from '~/common';
import SharedBack from '~/components/Workspace/Page/Back';
import { useSending, useUnsaved } from './unsaved';
import { useLocalize } from '~/hooks';

/** The way back to the agents list, naming the agent being edited. */
export default function Back({
  name,
  onSaveAndLeave,
  isSaving,
  sent,
  onBack,
}: {
  name: string;
  /** Saves, then calls back once the save has landed. */
  onSaveAndLeave: (leave: () => void, onCancel?: () => void) => void;
  isSaving?: boolean;
  /** The form as the running save sent it. */
  sent?: AgentForm;
  /** Set while the agent's secrets are open, and leads from them to the agent. */
  onBack?: () => void;
}) {
  const localize = useLocalize();
  const unsaved = useUnsaved();
  const sending = useSending(sent);
  const [, setParams] = useSearchParams();
  return (
    <SharedBack
      centered
      parent={localize('com_ui_agents')}
      backLabel={localize('com_agents_editor_back')}
      name={name || localize('com_agents_editor_untitled')}
      isSaving={isSaving}
      unsaved={unsaved}
      sending={sending}
      onLeave={() => setParams({})}
      onSaveAndLeave={onSaveAndLeave}
      within={
        onBack && {
          name: localize('com_ui_secrets'),
          backLabel: localize('com_ui_back_to_builder'),
          onBack,
        }
      }
    />
  );
}
