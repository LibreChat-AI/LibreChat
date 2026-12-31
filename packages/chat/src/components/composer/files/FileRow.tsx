import { useEffect, useId, useState } from 'react';
import { isSvgMimeType } from 'librechat-data-provider';
import { Button, cn, useLocalize, useToastContext } from '@librechat/client';
import type { Dispatch, ReactNode, FC, SetStateAction } from 'react';
import type { EToolResources } from 'librechat-data-provider';
import type { ExtendedFile } from '../../../core/files';
import { isInlineablePastedText } from '../../../core/files';
import { useFilesHost } from '../../../react/files';
import FileContainer from './FileContainer';
import Image from './Image';

/**
 * Shared wrapper with a stable module-scope identity. Passing an inline arrow as
 * `Wrapper` makes it a new component type on every render, so React remounts the
 * whole row and any focused control inside it loses focus.
 */
export const FileRowWrapper = ({ children }: { children: ReactNode }): React.JSX.Element => (
  <div className="flex flex-wrap gap-2">{children}</div>
);

const availabilityLabels = {
  trashed: 'com_files_in_trash',
  unavailable: 'com_ui_exhibit_shared_gone',
  loading: 'com_ui_loading',
  failed: 'com_files_load_failed',
} as const;

export type FileRowProps = {
  files: Map<string, ExtendedFile> | undefined;
  abortUpload?: (fileId?: string) => void;
  setFiles: Dispatch<SetStateAction<Map<string, ExtendedFile>>>;
  setFilesLoading?: Dispatch<SetStateAction<boolean>>;
  fileFilter?: (file: ExtendedFile) => boolean;
  agent_id?: string;
  tool_resource?: EToolResources;
  index?: number;
  Wrapper?: FC<{ children: ReactNode }>;
  /** Marks chips the composer generated from a long paste. Provenance comes from the caller's
   * marker registry rather than the filename, which a deliberate upload can share. */
  isPastedTextFile?: (file: ExtendedFile) => boolean;
  /** Hides the paste actions while a replacement upload or inline move is in flight for the
   * chip, so the same original cannot be acted on twice. */
  isPasteActionPending?: (file: ExtendedFile) => boolean;
  /** Opens the paste editor. Only the composer passes it, so other rows stay inert chips. */
  onEditPastedText?: (file: ExtendedFile) => void;
  /** Returns a paste to the composer, offered from the chip's subtitle line. */
  onMovePastedTextInline?: (file: ExtendedFile) => void;
  /** How many files show until the rest are asked for. The most recently added stay shown, so a
   * new upload never lands out of sight. Uncapped when omitted. */
  limit?: number;
  /** Extra classes for a chip's surface, for a host whose own surface the default one stands out
   * from too much. */
  chipClassName?: string;
};

export default function FileRow({
  files: _files,
  setFiles,
  abortUpload,
  setFilesLoading,
  agent_id,
  tool_resource,
  index,
  fileFilter,
  Wrapper,
  isPastedTextFile,
  isPasteActionPending,
  onEditPastedText,
  onMovePastedTextInline,
  limit,
  chipClassName,
}: FileRowProps): React.JSX.Element | null {
  const listId = useId();
  const [expanded, setExpanded] = useState(false);
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const files = Array.from(_files?.values() ?? []).filter((file) =>
    fileFilter ? fileFilter(file) : true,
  );

  const { useDeleteFile, getPreviewUrl } = useFilesHost();
  const deleteFile = useDeleteFile({ agent_id, tool_resource, index });

  useEffect(() => {
    if (!setFilesLoading) return;
    setFilesLoading(files.some((file) => file.progress < 1 && !isInlineablePastedText(file)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [files]);

  if (files.length === 0) {
    return null;
  }

  const { uniqueFiles } = files.reduce<{
    map: Map<string, boolean>;
    uniqueFiles: ExtendedFile[];
  }>(
    (acc, current) => {
      if (!acc.map.has(current.file_id)) {
        acc.map.set(current.file_id, true);
        acc.uniqueFiles.push(current);
      }
      return acc;
    },
    { map: new Map<string, boolean>(), uniqueFiles: [] },
  );
  /** Folding away a single file would save no room over the control that reveals it. */
  const foldable = limit != null && uniqueFiles.length > limit + 1;
  const shownFiles = foldable && !expanded ? uniqueFiles.slice(-limit) : uniqueFiles;
  const hiddenCount = uniqueFiles.length - shownFiles.length;

  const renderFiles = () => {
    return (
      /* `items-center` so a card and a thumbnail of different heights share
         one baseline instead of hanging from the top of the tallest row. */
      <div id={listId} className="flex w-full max-w-full flex-wrap items-center gap-1.5">
        {shownFiles.map((file: ExtendedFile, fileIndex: number) => {
          const handleDelete = () => {
            if (abortUpload && file.progress < 1) {
              abortUpload(file.file_id);
            }
            if (file.progress >= 1 && !file.attached) {
              showToast({
                message: localize('com_ui_deleting_file'),
                status: 'info',
              });
            }
            deleteFile({ file, setFiles });
          };
          const status = file.availability && localize(availabilityLabels[file.availability]);
          const name = file.filename || (status && localize('com_ui_file'));
          const label = status ? `${name}, ${status}` : undefined;
          const isImage =
            !status && (file.type?.startsWith('image') ?? false) && !isSvgMimeType(file.type);
          const isPastedText = isPastedTextFile?.(file) === true;
          const textPreview = isPastedText
            ? (file.pastedText ?? file.textPreview ?? file.text)
            : null;
          const isEditablePaste =
            onEditPastedText != null &&
            isPastedText &&
            (file.progress >= 1 || isInlineablePastedText(file) || file.file != null) &&
            !isPasteActionPending?.(file);

          return (
            /* Sized by its content, not parked in a fixed 70px slot: a 56px
                 thumbnail in a 70px slot left 14px of dead space beside it, so
                 the gap between two images read as far wider than the gap
                 beside a file card, which overflowed the same slot. */
            /* `flex`, not the default block: `Image`'s root is inline-block,
                 which sits on a text baseline and adds descender space under
                 the thumbnail, floating it above the cards beside it. */
            /* Keyed by place in the whole list, so folding never hands a chip another file. */
            <div key={hiddenCount + fileIndex} className="flex max-w-full shrink-0">
              {isImage ? (
                <Image
                  alt={file.filename || undefined}
                  url={getPreviewUrl(file.file_id) ?? file.preview ?? file.filepath}
                  onDelete={handleDelete}
                  progress={file.progress}
                  source={file.source}
                />
              ) : (
                /* Ordinary cards match the image height; text previews grow to fit their snippet. */
                <FileContainer
                  file={file}
                  displayName={name}
                  subtitle={status && <div className="text-text-secondary truncate">{status}</div>}
                  textPreview={textPreview}
                  containerClassName="max-w-full"
                  onDelete={handleDelete}
                  buttonClassName={cn(!isPastedText && 'h-[3.625rem]', chipClassName)}
                  onClick={isEditablePaste ? () => onEditPastedText(file) : undefined}
                  ariaLabel={
                    isEditablePaste
                      ? localize('com_ui_pasted_text_edit_chip', { 0: file.filename ?? '' })
                      : label
                  }
                  subtitleAction={
                    isEditablePaste && onMovePastedTextInline != null
                      ? {
                          label: localize('com_ui_pasted_text_move_inline'),
                          onClick: () => onMovePastedTextInline(file),
                        }
                      : undefined
                  }
                />
              )}
            </div>
          );
        })}
      </div>
    );
  };

  /* The control leads the list so it stays put while the older files open beneath it. A capped
     row keeps this shape when it stops folding, so removing a file never remounts the rest. */
  const content =
    limit == null ? (
      renderFiles()
    ) : (
      <div className="flex w-full max-w-full flex-col items-start gap-1.5">
        {foldable && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-controls={listId}
            aria-expanded={expanded}
            onClick={() => setExpanded((previous) => !previous)}
          >
            {expanded
              ? localize('com_ui_show_less')
              : localize('com_ui_show_all_files', { count: uniqueFiles.length })}
          </Button>
        )}
        {renderFiles()}
      </div>
    );

  if (Wrapper) {
    return <Wrapper>{content}</Wrapper>;
  }

  return content;
}
