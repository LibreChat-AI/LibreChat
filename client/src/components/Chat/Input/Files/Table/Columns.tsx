import { useMemo } from 'react';
import { atom, useAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import { FileIcon, Checkbox, TooltipAnchor } from '@librechat/client';
import { ImagePreview, getFileType } from '@librechat/chat/components';
import type { ColumnDef } from '@tanstack/react-table';
import type { TFile } from 'librechat-data-provider';
import { formatFileSize } from '~/utils';
import { useLocalize } from '~/hooks';
import { fileLabel } from './labels';

function Filename({ file, detail }: { file: TFile; detail: string }) {
  const image = file.type?.startsWith('image/') ? file.preview || file.filepath : undefined;
  const failure = useMemo(() => atom<string | undefined>(undefined), []);
  const [failedImage, setFailedImage] = useAtom(failure);
  const index = file.filename.lastIndexOf('.');
  const extension = index > 0 && index < file.filename.length - 1 ? file.filename.slice(index) : '';
  const stem = extension ? file.filename.slice(0, index) : file.filename;
  return (
    <div className="flex min-w-0 items-center gap-3">
      {image && image !== failedImage ? (
        <span className="shrink-0" onErrorCapture={() => setFailedImage(image)}>
          <ImagePreview url={image} alt={file.filename} className="size-9 shrink-0" />
        </span>
      ) : (
        <FileIcon fileType={getFileType(file.type || 'application/octet-stream')} />
      )}
      <div className="min-w-0">
        <TooltipAnchor
          description={file.filename}
          render={
            <span
              tabIndex={0}
              aria-label={file.filename}
              className="flex max-w-full items-baseline"
            >
              <span className="truncate">{stem}</span>
              <span className="max-w-[45%] shrink-0 truncate">{extension}</span>
            </span>
          }
        />
        {detail && <span className="text-text-secondary block truncate text-xs">{detail}</span>}
      </div>
    </div>
  );
}

export function useColumns(narrow: boolean): ColumnDef<TFile>[] {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  return useMemo(() => {
    const formatter = new Intl.DateTimeFormat(i18n.language, {
      day: 'numeric',
      month: narrow ? 'numeric' : 'short',
      year: narrow ? '2-digit' : 'numeric',
    });
    function updated(file: TFile) {
      const date = new Date(file.updatedAt ?? '');
      return Number.isNaN(date.getTime()) ? '' : formatter.format(date);
    }
    return [
      {
        id: 'select',
        size: 44,
        enableSorting: false,
        header: ({ table }) => (
          <Checkbox
            aria-label={localize('com_ui_select_all')}
            checked={
              table.getIsAllPageRowsSelected() ||
              (table.getIsSomePageRowsSelected() && 'indeterminate')
            }
            onCheckedChange={(value) => table.toggleAllPageRowsSelected(!!value)}
          />
        ),
        cell: ({ row }) => (
          <Checkbox
            aria-label={localize('com_files_select_named', { 0: row.original.filename })}
            checked={row.getIsSelected()}
            onCheckedChange={(value) => row.toggleSelected(!!value)}
          />
        ),
      },
      {
        accessorKey: 'filename',
        header: localize('com_ui_name'),
        cell: ({ row }) => (
          <Filename
            file={row.original}
            detail={
              narrow
                ? [updated(row.original), formatFileSize(row.original.bytes)]
                    .filter(Boolean)
                    .join(' · ')
                : ''
            }
          />
        ),
      },
      {
        accessorKey: 'updatedAt',
        header: localize('com_ui_sort_updated'),
        size: 145,
        cell: ({ row }) => updated(row.original),
      },
      {
        accessorKey: 'bytes',
        header: localize('com_ui_size'),
        size: 100,
        cell: ({ row }) => formatFileSize(row.original.bytes),
      },
      {
        id: 'actions',
        enableSorting: false,
        header: () => (
          <span className={narrow ? 'sr-only' : undefined}>
            {localize('com_assistants_actions')}
          </span>
        ),
      },
      {
        id: 'source',
        accessorFn: (file) => fileLabel('source', file.source),
        filterFn: 'equalsString',
      },
      {
        id: 'context',
        accessorFn: (file) => fileLabel('context', file.context),
        filterFn: 'equalsString',
      },
    ];
  }, [localize, i18n.language, narrow]);
}
