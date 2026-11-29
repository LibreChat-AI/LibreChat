import { useRef, useState } from 'react';
import { Info, Download, Eye, Trash2 } from 'lucide-react';
import { getPreviewKind, shouldUseExtractedTextPreview } from '@librechat/chat';
import { apiBaseUrl, FileSources, checkOpenAIStorage } from 'librechat-data-provider';
import {
  Button,
  TooltipAnchor,
  useMediaQuery,
  OGDialog,
  OGDialogContent,
  OGDialogHeader,
  OGDialogTitle,
  useToastContext,
} from '@librechat/client';
import type { TFile } from 'librechat-data-provider';
import { isLocallyStoredSource } from '~/components/Chat/Messages/Content/Parts/LogLink';
import FilePreviewDialog from '~/components/Chat/Messages/Content/FilePreviewDialog';
import { formatFileSize, getDownloadFilename, triggerDownload } from '~/utils';
import { useCodeOutputDownload, useFileDownload } from '~/data-provider';
import { useLocalize } from '~/hooks';
import { labels } from './labels';
import Confirm from './Confirm';

export default function Actions({
  file,
  onDelete,
  deleting,
}: {
  file: TFile;
  onDelete: (files: TFile[]) => Promise<void>;
  deleting: boolean;
}) {
  const localize = useLocalize();
  const narrow = useMediaQuery('(max-width: 639px)');
  const { showToast } = useToastContext();
  const [dialog, setDialog] = useState<'details' | 'preview'>();
  const details = useRef<HTMLButtonElement>(null);
  const preview = useRef<HTMLButtonElement>(null);
  const [snapshot, setSnapshot] = useState<TFile>();
  const remove = useRef<HTMLButtonElement>(null);
  const owned = useFileDownload(file.user, file.file_id, { direct: false });
  const prefix = apiBaseUrl() + '/api/files/code/download/';
  const codePath =
    file.source === FileSources.execute_code &&
    file.filepath?.startsWith(prefix) &&
    /^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+(?:\?[^#]*)?$/.test(file.filepath.slice(prefix.length))
      ? file.filepath
      : undefined;
  const code = useCodeOutputDownload(codePath);
  const download = codePath ? code : owned;
  const original =
    isLocallyStoredSource(file.source) ||
    (file.source != null && checkOpenAIStorage(file.source) && 'model' in file && !!file.model);
  function describe(value?: string) {
    const key = value && labels[value];
    return key ? localize(key) : localize('com_ui_unknown');
  }
  const canPreview =
    (original && !!getPreviewKind(file.filename, file.type, file.source)) ||
    shouldUseExtractedTextPreview(file.llmDeliveryPath);
  const items = [
    {
      icon: Info,
      label: localize('com_ui_details'),
      ref: details,
      onClick: () => setDialog('details'),
    },
    {
      icon: Eye,
      label: localize('com_ui_preview'),
      show: canPreview,
      ref: preview,
      onClick: () => setDialog('preview'),
    },
    {
      icon: Download,
      label: localize('com_ui_download'),
      show: original || !!codePath,
      disabled: download.isFetching,
      onClick: async () => {
        const result = await download.refetch();
        if (result.isError || !result.data) {
          showToast({ status: 'error', message: localize('com_ui_download_error') });
          return;
        }
        triggerDownload(result.data, getDownloadFilename(file.filename, file.file_id, file.source));
      },
    },
    {
      icon: Trash2,
      label: localize('com_ui_delete'),
      ref: remove,
      disabled: deleting,
      onClick: () => {
        setDialog(undefined);
        setSnapshot(file);
      },
    },
  ];
  return (
    <>
      <div className="grid w-fit grid-cols-1 gap-1 sm:grid-cols-4 sm:gap-2">
        {items.map((item, index) => {
          if (narrow && index > 0) return null;
          if (item.show === false) return <span key={item.label} aria-hidden="true" />;
          const Icon = item.icon;
          return (
            <TooltipAnchor
              key={item.label}
              description={item.label}
              render={
                <Button
                  variant="row-action"
                  size="icon-sm"
                  ref={item.ref}
                  aria-label={localize('com_files_action_for', {
                    action: item.label,
                    name: file.filename,
                  })}
                  disabled={item.disabled}
                  onClick={item.onClick}
                >
                  <Icon className="size-4" />
                </Button>
              }
            />
          );
        })}
      </div>
      {dialog === 'details' && (
        <OGDialog open onOpenChange={(open) => !open && setDialog(undefined)} triggerRef={details}>
          <OGDialogContent title={localize('com_ui_details')} className="w-11/12 max-w-md">
            <OGDialogHeader>
              <OGDialogTitle>{localize('com_ui_details')}</OGDialogTitle>
            </OGDialogHeader>
            <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
              {[
                [localize('com_ui_name'), file.filename],
                [localize('com_ui_size'), formatFileSize(file.bytes)],
                [localize('com_ui_storage'), describe(file.source)],
                [localize('com_ui_context'), describe(file.context)],
              ].map(([label, value]) => (
                <div className="contents" key={label}>
                  <dt className="text-text-secondary">{label}</dt>
                  <dd className="break-all">{value || localize('com_ui_unknown')}</dd>
                </div>
              ))}
            </dl>
            {narrow && (
              <div className="flex flex-wrap gap-2">
                {items
                  .slice(1)
                  .filter((item) => item.show !== false)
                  .map((item) => (
                    <Button
                      key={item.label}
                      ref={item.ref}
                      variant="outline"
                      disabled={item.disabled}
                      onClick={item.onClick}
                    >
                      {item.label}
                    </Button>
                  ))}
              </div>
            )}
          </OGDialogContent>
        </OGDialog>
      )}
      {snapshot && (
        <Confirm
          files={[snapshot]}
          triggerRef={narrow ? details : remove}
          onClose={() => setSnapshot(undefined)}
          onConfirm={() => {
            void onDelete([snapshot]);
          }}
        />
      )}
      {dialog === 'preview' && (
        <FilePreviewDialog
          open
          onOpenChange={(open) => !open && setDialog(undefined)}
          triggerRef={narrow ? details : preview}
          fileName={file.filename}
          fileId={file.file_id}
          fileType={file.type}
          fileSource={file.source}
          fileSize={file.bytes}
          deliveryPath={file.llmDeliveryPath}
        />
      )}
    </>
  );
}
