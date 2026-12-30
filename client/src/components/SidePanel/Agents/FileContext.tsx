import { memo, useId, useMemo, useRef, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { Folder, Plus, Upload } from 'lucide-react';
import { EModelEndpoint, EToolResources } from 'librechat-data-provider';
import { Button, DropdownPopup, InfoHoverCard, SharePointIcon } from '@librechat/client';
import type { ExtendedFile } from '~/common';
import { useSharePointFileHandlingNoChatContext } from '~/hooks/Files/useSharePointFileHandling';
import { useFileHandlingNoChatContext } from '~/hooks/Files/useFileHandling';
import { useAgentFileConfig, useLocalize, useLazyEffect } from '~/hooks';
import useSharePointEnabled from '~/hooks/Files/useSharePointEnabled';
import { useWorkspace } from '~/components/Workspace/presentation';
import { SharePointPickerDialog } from '~/components/SharePoint';
import { RowHead } from '~/components/Workspace/Page/Section';
import FileRow from '~/components/Chat/Input/Files/FileRow';
import { isEphemeralAgent } from '~/common';

function FileContext({
  agent_id,
  files: _files,
  showHeader = true,
}: {
  agent_id: string;
  files?: [string, ExtendedFile][];
  showHeader?: boolean;
}) {
  const localize = useLocalize();
  const headingId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const [files, setFiles] = useState<Map<string, ExtendedFile>>(new Map());
  const fileHandlingState = useMemo(() => ({ files, setFiles, conversation: null }), [files]);
  const [isPopoverActive, setIsPopoverActive] = useState(false);
  const [isSharePointDialogOpen, setIsSharePointDialogOpen] = useState(false);
  const sharePointEnabled = useSharePointEnabled();
  const { endpointFileConfig, providerValue, endpointType } = useAgentFileConfig();
  const endpointOverride = providerValue || EModelEndpoint.agents;

  const { handleFileChange, handleFiles } = useFileHandlingNoChatContext(
    {
      additionalMetadata: { agent_id, tool_resource: EToolResources.context },
      endpointOverride,
      endpointTypeOverride: endpointType,
      fileSetter: setFiles,
    },
    fileHandlingState,
  );
  const { handleSharePointFiles } = useSharePointFileHandlingNoChatContext(
    {
      additionalMetadata: { agent_id, tool_resource: EToolResources.context },
      endpointOverride,
      endpointTypeOverride: endpointType,
      fileSetter: setFiles,
    },
    fileHandlingState,
  );
  useLazyEffect(
    () => {
      if (_files) {
        setFiles(new Map(_files));
      }
    },
    [_files],
    750,
  );
  const workspace = useWorkspace();
  const isUploadDisabled = endpointFileConfig?.disabled ?? false;
  const disabledUploadButton = isEphemeralAgent(agent_id);
  if (isUploadDisabled) {
    return null;
  }

  const handleLocalFileClick = () => {
    // necessary to reset the input
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
    fileInputRef.current?.click();
  };
  const dropdownItems = [
    {
      label: localize('com_files_upload_local_machine'),
      onClick: handleLocalFileClick,
      icon: <Folder className="size-4" />,
    },
    {
      label: localize('com_files_upload_sharepoint'),
      onClick: () => setIsSharePointDialogOpen(true),
      icon: <SharePointIcon className="size-4" />,
    },
  ];

  const addLabel = localize(workspace ? 'com_ui_add_file' : 'com_ui_upload_file_context');
  const fileCount = files.size;

  const addControl = sharePointEnabled ? (
    <DropdownPopup
      gutter={2}
      menuId="file-context-upload-menu"
      isOpen={isPopoverActive}
      setIsOpen={setIsPopoverActive}
      trigger={
        <Ariakit.MenuButton
          ref={addButtonRef}
          disabled={disabledUploadButton}
          aria-label={addLabel}
          render={<Button variant="section-add" className={workspace ? '-me-2' : undefined} />}
        >
          <Plus className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
          {workspace ? addLabel : localize('com_ui_add')}
        </Ariakit.MenuButton>
      }
      items={dropdownItems}
      modal={true}
      unmountOnHide={true}
    />
  ) : (
    <Button
      variant="section-add"
      className={workspace ? '-me-2' : undefined}
      disabled={disabledUploadButton}
      aria-label={addLabel}
      onClick={handleLocalFileClick}
    >
      <Plus className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
      {workspace ? addLabel : localize('com_ui_add')}
    </Button>
  );

  const Wrapper = !workspace && showHeader ? 'section' : 'div';

  return (
    <Wrapper
      aria-labelledby={!workspace && showHeader ? headingId : undefined}
      className="flex flex-col gap-2"
    >
      {workspace && (
        <RowHead
          label={localize('com_agents_file_context_label')}
          info={localize('com_agents_file_context_description')}
        >
          {addControl}
        </RowHead>
      )}
      {!workspace && (
        <div className="flex items-center justify-between gap-2">
          {showHeader ? (
            <div className="flex min-w-0 items-center gap-1.5">
              <h3
                id={headingId}
                className="text-text-secondary text-2xs truncate font-medium tracking-wide uppercase"
              >
                {localize('com_agents_file_context_label')}
              </h3>
              {/* A sentence or two, so it opens as a card like the other capabilities' info
                  rather than a tooltip, which is for a short name. */}
              <InfoHoverCard text={localize('com_agents_file_context_description')} />
              {fileCount > 0 && (
                <span className="bg-surface-tertiary text-text-secondary text-3xs inline-flex h-4 min-w-[1rem] items-center justify-center rounded-full px-1.5 font-medium">
                  {fileCount}
                </span>
              )}
            </div>
          ) : (
            <span />
          )}
          {addControl}
        </div>
      )}
      {fileCount > 0 && (
        <FileRow
          files={files}
          setFiles={setFiles}
          agent_id={agent_id}
          tool_resource={EToolResources.context}
          chipClassName={workspace ? 'h-auto max-w-full bg-transparent' : undefined}
          Wrapper={({ children }) => (
            <div data-agent-files={workspace ? '' : undefined} className="flex flex-wrap gap-2">
              {children}
            </div>
          )}
        />
      )}
      {workspace && (
        <div
          onDragOver={(event) => {
            if (event.dataTransfer.types.includes('Files')) {
              event.preventDefault();
              event.stopPropagation();
              event.dataTransfer.dropEffect = disabledUploadButton ? 'none' : 'copy';
            }
          }}
          onDrop={(event) => {
            event.preventDefault();
            event.stopPropagation();
            if (!disabledUploadButton && event.dataTransfer.files.length > 0) {
              void handleFiles(event.dataTransfer.files);
            }
          }}
        >
          <button
            type="button"
            data-agent-drop=""
            disabled={disabledUploadButton}
            onClick={handleLocalFileClick}
            className="border-border-control text-text-secondary hover:enabled:bg-surface-hover focus-visible:ring-focus-control disabled:text-text-tertiary flex min-h-14 w-full items-center justify-center gap-2 rounded-lg border border-dashed px-3 py-2 text-sm focus-visible:ring-2 disabled:cursor-not-allowed"
          >
            <Upload aria-hidden="true" className="size-4 shrink-0" />
            {localize(disabledUploadButton ? 'com_agents_save_to_upload' : 'com_agents_drop_files')}
          </button>
        </div>
      )}
      <input
        multiple={true}
        type="file"
        className="hidden"
        tabIndex={-1}
        ref={fileInputRef}
        disabled={disabledUploadButton}
        onChange={handleFileChange}
      />
      <SharePointPickerDialog
        isOpen={isSharePointDialogOpen}
        onOpenChange={setIsSharePointDialogOpen}
        onFilesSelected={(sharePointFiles) => void handleSharePointFiles(sharePointFiles)}
        maxSelectionCount={endpointFileConfig?.fileLimit}
        returnFocusRef={addButtonRef}
      />
    </Wrapper>
  );
}

const MemoizedFileContext = memo(FileContext);
MemoizedFileContext.displayName = 'FileContext';

export default MemoizedFileContext;
