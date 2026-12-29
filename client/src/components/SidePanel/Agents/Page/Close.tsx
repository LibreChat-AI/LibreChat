import { X } from 'lucide-react';
import { Button, OGDialogClose } from '@librechat/client';
import { useLocalize } from '~/hooks';

/** Align the close button with the other actions in a wrapping dialog header. */
export default function Close() {
  const localize = useLocalize();
  return (
    <OGDialogClose asChild>
      <Button
        type="button"
        variant="ghost"
        size="icon-button-sm"
        aria-label={localize('com_ui_close')}
      >
        <X className="size-4" aria-hidden="true" />
      </Button>
    </OGDialogClose>
  );
}
