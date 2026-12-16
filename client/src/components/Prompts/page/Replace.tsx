import { OGDialog, OGDialogTemplate } from '@librechat/client';
import { useLocalize } from '~/hooks';

/** Asks before a version picked from the history replaces text that is not saved yet. */
export default function Replace({
  open,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const localize = useLocalize();
  return (
    <OGDialog open={open} onOpenChange={(next) => !next && onCancel()}>
      <OGDialogTemplate
        showCloseButton={false}
        title={localize('com_ui_prompt_replace_title')}
        className="max-w-[28.125rem]"
        main={
          <p className="text-text-primary text-start text-sm">
            {localize('com_ui_prompt_replace_desc')}
          </p>
        }
        selection={{
          selectHandler: onConfirm,
          selectText: localize('com_ui_prompt_replace_confirm'),
        }}
      />
    </OGDialog>
  );
}
