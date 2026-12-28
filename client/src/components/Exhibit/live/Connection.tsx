import { OGDialog, OGDialogTemplate } from '@librechat/client';
import Connect from '~/components/Marketplace/Connect';
import useLocalize from '~/hooks/useLocalize';

/** Signs a person in to a server that a page reads from, with the same controls as elsewhere. */
export default function Connection({ server, onClose }: { server: string; onClose: () => void }) {
  const localize = useLocalize();
  return (
    <OGDialog open onOpenChange={(isOpen) => !isOpen && onClose()}>
      <OGDialogTemplate
        showCloseButton
        showCancelButton={false}
        className="max-w-md"
        title={localize('com_ui_exhibit_live_connect_title', { 0: server })}
        description={localize('com_ui_exhibit_live_connect_about')}
        main={<Connect serverName={server} onConnected={onClose} />}
      />
    </OGDialog>
  );
}
