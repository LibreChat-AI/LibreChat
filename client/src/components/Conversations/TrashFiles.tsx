import { useId } from 'react';
import { Label, Checkbox, InfoHoverCard } from '@librechat/client';
import { useLocalize } from '~/hooks';

type TrashFilesProps = {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
};

/** The choice, in the dialogs that delete chats, to move the files of those chats to Trash too. */
export default function TrashFiles({ label, checked, disabled, onChange }: TrashFilesProps) {
  const localize = useLocalize();
  const id = useId();

  return (
    <div className="flex items-center gap-2">
      <Checkbox
        id={id}
        checked={checked}
        disabled={disabled}
        aria-labelledby={`${id}-label`}
        onCheckedChange={(value) => onChange(value === true)}
      />
      <Label id={`${id}-label`} htmlFor={id} className="w-auto min-w-0 cursor-pointer">
        {label}
      </Label>
      <InfoHoverCard icon="info" text={localize('com_ui_delete_chat_files_info')} />
    </div>
  );
}
