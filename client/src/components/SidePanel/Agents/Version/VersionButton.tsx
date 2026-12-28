import { History } from 'lucide-react';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { Panel } from '~/common';

interface VersionButtonProps {
  setActivePanel: (panel: Panel) => void;
}

const VersionButton = ({ setActivePanel }: VersionButtonProps) => {
  const localize = useLocalize();

  return (
    <Button
      variant="subtle"
      size="dense"
      shape="theme"
      onClick={() => setActivePanel(Panel.version)}
      aria-label={localize('com_ui_agent_version')}
      className="h-auto min-h-9 min-w-fit flex-1 whitespace-normal"
    >
      <History className="size-theme-icon" strokeWidth={1.75} aria-hidden="true" />
      {localize('com_ui_agent_version')}
    </Button>
  );
};

export default VersionButton;
