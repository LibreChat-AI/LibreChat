import { useId, useMemo, useRef, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { Folder, Upload } from 'lucide-react';
import { EModelEndpoint } from 'librechat-data-provider';
import { Button, Checkbox, DropdownPopup, Label, SharePointIcon } from '@librechat/client';
import type { Dispatch, SetStateAction, ChangeEvent } from 'react';
import type { EToolResources } from 'librechat-data-provider';
import type { SharePointFile } from '~/data-provider/Files/sharepoint';
import type { ExtendedFile } from '~/common';
import { useSharePointFileHandlingNoChatContext } from '~/hooks/Files/useSharePointFileHandling';
import { useFileHandlingNoChatContext } from '~/hooks/Files/useFileHandling';
import { SharePointPickerDialog } from '~/components/SharePoint';
import { useAgentFileConfig, useLocalize } from '~/hooks';
import { useGetStartupConfig } from '~/data-provider';
import { isEphemeralAgent } from '~/common';
import { formatFileSize } from '~/utils';
import Group from '../Builder/Group';

type Props = {
  agentId: string;
  resource: EToolResources;
  title: string;
  info: string;
  uploadLabel: string;
  files: Map<string, ExtendedFile>;
  setFiles: Dispatch<SetStateAction<Map<string, ExtendedFile>>>;
  selected: Set<string>;
  onSelect: (fileId: string, on: boolean) => void;
  /** Runs once files are on their way, for a resource that needs its capability on. */
  onUpload?: () => void;
};

/** One resource's files: its heading with Upload, then a checkbox row per file. Removing
 *  is the dialog's, so a row only marks its file. */
export default function Section({
  agentId,
  resource,
  title,
  info,
  uploadLabel,
  files,
  setFiles,
  selected,
  onSelect,
  onUpload,
}: Props) {
  const localize = useLocalize();
  const inputRef = useRef<HTMLInputElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const sharePointRef = useRef<HTMLButtonElement>(null);
  const state = useMemo(() => ({ files, setFiles, conversation: null }), [files, setFiles]);
  const { data: startupConfig } = useGetStartupConfig();
  const { endpointFileConfig, providerValue, endpointType } = useAgentFileConfig();
  const options = {
    additionalMetadata: { agent_id: agentId, tool_resource: resource },
    endpointOverride: providerValue || EModelEndpoint.agents,
    endpointTypeOverride: endpointType,
    fileSetter: setFiles,
  };
  const { handleFileChange } = useFileHandlingNoChatContext(options, state);
  const { handleSharePointFiles, isProcessing, downloadProgress } =
    useSharePointFileHandlingNoChatContext(options, state);

  const unsaved = isEphemeralAgent(agentId);
  const canUpload = endpointFileConfig?.disabled !== true;
  const rows = Array.from(files.values());

  const pickLocal = () => {
    if (inputRef.current) {
      /* Cleared so picking the same file again still fires a change. */
      inputRef.current.value = '';
    }
    inputRef.current?.click();
  };

  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    if (event.target.files && event.target.files.length > 0) {
      onUpload?.();
    }
    handleFileChange(event);
  };

  const handlePicked = async (picked: SharePointFile[]) => {
    try {
      await handleSharePointFiles(picked);
      if (picked.length > 0) {
        onUpload?.();
      }
      setPickerOpen(false);
    } catch (error) {
      console.error('SharePoint file processing error:', error);
    }
  };

  const trigger = (
    <>
      <Upload className="size-4" aria-hidden="true" />
      {localize('com_ui_upload')}
    </>
  );

  const upload = startupConfig?.sharePointFilePickerEnabled ? (
    <DropdownPopup
      gutter={2}
      menuId={`${resource}-upload-menu`}
      isOpen={menuOpen}
      setIsOpen={setMenuOpen}
      trigger={
        <Ariakit.MenuButton
          disabled={unsaved}
          aria-label={uploadLabel}
          render={<Button type="button" variant="outline" size="sm" />}
        >
          {trigger}
        </Ariakit.MenuButton>
      }
      items={[
        {
          label: localize('com_files_upload_local_machine'),
          onClick: pickLocal,
          icon: <Folder className="icon-md" />,
        },
        {
          label: localize('com_files_upload_sharepoint'),
          onClick: () => setPickerOpen(true),
          icon: <SharePointIcon className="icon-md" />,
          /** Menu items that open dialogs keep the menu mounted and hand focus back on close. */
          hideOnClick: false,
          ref: sharePointRef,
          render: (props) => <button {...props} />,
        },
      ]}
      modal={true}
      unmountOnHide={true}
    />
  ) : (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={unsaved}
      aria-label={uploadLabel}
      onClick={pickLocal}
    >
      {trigger}
    </Button>
  );

  return (
    <Group title={title} info={info} action={canUpload ? upload : undefined}>
      {rows.length > 0 && (
        <ul className="flex flex-col">
          {rows.map((file) => (
            <li key={file.file_id}>
              <FileItem
                file={file}
                checked={selected.has(file.file_id)}
                onCheckedChange={(on) => onSelect(file.file_id, on)}
              />
            </li>
          ))}
        </ul>
      )}
      {unsaved && (
        <p className="text-text-secondary text-xs">{localize('com_agents_file_search_disabled')}</p>
      )}
      {canUpload && (
        <>
          <input
            multiple={true}
            type="file"
            className="hidden"
            tabIndex={-1}
            ref={inputRef}
            disabled={unsaved}
            onChange={handleChange}
          />
          <SharePointPickerDialog
            isOpen={pickerOpen}
            triggerRef={sharePointRef}
            onOpenChange={setPickerOpen}
            onFilesSelected={handlePicked}
            disabled={unsaved}
            isDownloading={isProcessing}
            downloadProgress={downloadProgress}
            maxSelectionCount={endpointFileConfig?.fileLimit}
          />
        </>
      )}
    </Group>
  );
}

/** A file waits for its upload to finish before it can be marked for removal. */
function FileItem({
  file,
  checked,
  onCheckedChange,
}: {
  file: ExtendedFile;
  checked: boolean;
  onCheckedChange: (on: boolean) => void;
}) {
  const id = useId();
  const uploading = file.progress < 1;
  return (
    <div className="flex min-h-12 items-center gap-3">
      <Checkbox
        id={id}
        checked={checked}
        disabled={uploading}
        onCheckedChange={(value) => onCheckedChange(value === true)}
        aria-labelledby={`${id}-name`}
      />
      <Label htmlFor={id} variant="row" className="flex min-w-0 flex-1 cursor-pointer flex-col">
        <span id={`${id}-name`} className="text-text-primary truncate text-sm">
          {file.filename}
        </span>
        <span className="text-text-secondary text-xs">
          {uploading ? `${Math.round(file.progress * 100)}%` : formatFileSize(file.size)}
        </span>
      </Label>
    </div>
  );
}
