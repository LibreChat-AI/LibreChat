import { memo } from 'react';
import { Button, TooltipAnchor } from '@librechat/client';
import { FilePlus, FolderPlus, Upload } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useLocalize } from '~/hooks';

interface TreeToolbarProps {
  onNewFile: () => void;
  onNewFolder: () => void;
  onUpload: () => void;
}

function Action({
  label,
  Icon,
  onClick,
}: {
  label: string;
  Icon: LucideIcon;
  onClick: () => void;
}) {
  return (
    <TooltipAnchor
      description={label}
      render={
        <Button
          type="button"
          variant="section-add"
          size="icon-xs"
          onClick={onClick}
          aria-label={label}
        >
          <Icon className="size-3.5" aria-hidden="true" />
        </Button>
      }
    />
  );
}

function TreeToolbar({ onNewFile, onNewFolder, onUpload }: TreeToolbarProps) {
  const localize = useLocalize();

  return (
    <div
      className="flex items-center gap-0.5 px-1.5 py-1"
      role="toolbar"
      aria-label={localize('com_ui_skill_content')}
    >
      <Action label={localize('com_ui_skill_new_file')} Icon={FilePlus} onClick={onNewFile} />
      <Action label={localize('com_ui_skill_new_folder')} Icon={FolderPlus} onClick={onNewFolder} />
      <Action label={localize('com_ui_skill_upload_file')} Icon={Upload} onClick={onUpload} />
    </div>
  );
}

export default memo(TreeToolbar);
