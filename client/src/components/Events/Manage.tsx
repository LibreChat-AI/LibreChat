import { OGDialog, OGDialogTemplate } from '@librechat/client';
import type { EventSetupAccess } from 'librechat-data-provider';
import type { MutableRefObject } from 'react';
import Connections from './Connections';
import { useLocalize } from '~/hooks';
import Letters from './Letters';
import Sources from './Sources';

/** The connections of this tenant in a dialog, opened from where a connection is needed. */
export default function Manage({
  access,
  hour12,
  onOpenChange,
  triggerRef,
}: {
  access: EventSetupAccess;
  /** The reader's clock preference, resolved by the host. */
  hour12: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef: MutableRefObject<HTMLButtonElement | null>;
}) {
  const localize = useLocalize();
  return (
    <OGDialog open onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <OGDialogTemplate
        title={localize('com_ui_events_connections')}
        description={localize('com_ui_events_connections_description')}
        className="w-11/12 max-w-lg"
        showCancelButton={false}
        showCloseButton={true}
        mainClassName="max-h-[70vh] overflow-y-auto"
        main={
          <div className="flex flex-col gap-6">
            <Connections access={access} />
            <Sources access={access} />
            <Letters access={access} hour12={hour12} />
          </div>
        }
      />
    </OGDialog>
  );
}
