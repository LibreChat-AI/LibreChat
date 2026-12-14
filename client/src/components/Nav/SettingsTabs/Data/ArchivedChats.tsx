import { useRef, useState } from 'react';
import { Button } from '@librechat/client';
import { ArchivedChatsModal } from '../General/ArchivedChatsModal';
import Row from '~/components/Nav/Settings/Row';
import { useLocalize } from '~/hooks';

export const ArchivedChats = () => {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  return (
    <Row id="archived-chats-label" label={localize('com_nav_archived_chats')}>
      <Button
        ref={triggerRef}
        variant="outline"
        onClick={() => setOpen(true)}
        aria-labelledby="archived-chats-label"
      >
        {localize('com_ui_manage')}
      </Button>
      {open && <ArchivedChatsModal open={open} onOpenChange={setOpen} triggerRef={triggerRef} />}
    </Row>
  );
};
