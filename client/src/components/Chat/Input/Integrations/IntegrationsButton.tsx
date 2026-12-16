import { memo, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { Database, ChevronDown } from 'lucide-react';
import { IntegrationsMenuContent } from './IntegrationsMenu';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

interface IntegrationsButtonProps {
  isPinned: boolean;
}

function IntegrationsButton({ isPinned }: IntegrationsButtonProps) {
  const localize = useLocalize();
  const [isPopoverOpen, setIsPopoverOpen] = useState(false);

  if (!isPinned) {
    return null;
  }

  const handleClosePopover = () => {
    setIsPopoverOpen(false);
  };

  return (
    <div className="flex">
      <Ariakit.MenuProvider open={isPopoverOpen} setOpen={setIsPopoverOpen}>
        <Ariakit.MenuButton
          className={cn(
            'group relative inline-flex items-center justify-center gap-1.5 rounded-full',
            'border-border-medium border text-sm font-medium transition-all md:w-full',
            'hover:bg-surface-hover size-9 bg-transparent p-2 shadow-sm hover:shadow-md active:shadow-inner md:p-3',
            isPopoverOpen && 'bg-surface-hover',
          )}
        >
          <Database className="icon-sm text-text-primary" />
          <span className="hidden truncate md:block">{localize('com_ui_integration_title')}</span>
          <ChevronDown className="text-text-secondary h-3 w-3" />
        </Ariakit.MenuButton>

        <Ariakit.Menu
          gutter={8}
          className={cn(
            'animate-popover z-50 flex max-h-[400px]',
            'rounded-theme-menu-panel flex-col overflow-auto overscroll-contain',
            'bg-surface-secondary text-text-primary px-1.5 py-1 shadow-lg',
            'border-border-light border',
            'min-w-[250px] outline-none',
          )}
          portal
        >
          <IntegrationsMenuContent onIntegrationConnected={handleClosePopover} />
        </Ariakit.Menu>
      </Ariakit.MenuProvider>
    </div>
  );
}

export default memo(IntegrationsButton);
