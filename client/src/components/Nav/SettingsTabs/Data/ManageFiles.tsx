import { useRef, useState } from 'react';
import { Button } from '@librechat/client';
import { MyFilesModal } from '~/components/Chat/Input/Files/MyFilesModal';
import Row from '~/components/Nav/Settings/Row';
import { useLocalize } from '~/hooks';

export const ManageFiles = () => {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  return (
    <Row id="manage-files-label" label={localize('com_sidepanel_manage_files')}>
      <Button
        ref={triggerRef}
        variant="outline"
        onClick={() => setOpen(true)}
        aria-labelledby="manage-files-label"
      >
        {localize('com_ui_manage')}
      </Button>
      {open && <MyFilesModal open={open} onOpenChange={setOpen} triggerRef={triggerRef} />}
    </Row>
  );
};
