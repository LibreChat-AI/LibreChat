import { useCallback, useState, useMemo } from 'react';
import { Trans } from 'react-i18next';
import { Link } from 'react-router-dom';
import { TrashIcon, ExternalLink, MessageSquare } from 'lucide-react';
import {
  Label,
  Button,
  Spinner,
  OGDialog,
  VirtualizedDataTable,
  OGDialogTitle,
  TooltipAnchor,
  OGDialogHeader,
  OGDialogTrigger,
  OGDialogContent,
  useToastContext,
  OGDialogTemplate,
} from '@librechat/client';
import type { SharedImageItem } from 'librechat-data-provider';
import type { TableColumn } from '@librechat/client';
import { useSharedImagesQuery, useRevokeSharedImageMutation } from '~/data-provider';
import Row from '~/components/Nav/Settings/Row';
import { withBasePath } from '~/utils/redirect';
import { NotificationSeverity } from '~/common';
import { useLocalize } from '~/hooks';
import { formatDate } from '~/utils';

const PAGE_SIZE = 50;

type SharedImageRow = SharedImageItem & Record<string, unknown>;
const getRowId = (row: SharedImageRow) => JSON.stringify([row.shareId, row.file_id]);

export default function SharedImages() {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const [isOpen, setIsOpen] = useState(false);
  const [isRevokeOpen, setIsRevokeOpen] = useState(false);
  const [revokeRow, setRevokeRow] = useState<SharedImageItem | null>(null);

  const { data, fetchNextPage, hasNextPage, isFetchingNextPage, isLoading, isError, refetch } =
    useSharedImagesQuery(
      { pageSize: PAGE_SIZE },
      {
        enabled: isOpen,
        refetchOnWindowFocus: false,
        refetchOnMount: false,
      },
    );

  const allImages = useMemo(() => data?.pages.flatMap((page) => page.images) ?? [], [data?.pages]);

  const handleFetchNextPage = useCallback(async () => {
    if (hasNextPage !== true || isFetchingNextPage) {
      return;
    }
    await fetchNextPage();
  }, [fetchNextPage, hasNextPage, isFetchingNextPage]);

  const revokeMutation = useRevokeSharedImageMutation({
    onSuccess: async () => {
      setIsRevokeOpen(false);
      setRevokeRow(null);
      await refetch();
      showToast({ message: localize('com_ui_revoke_shared_image_success') });
    },
    onError: () => {
      showToast({
        message: localize('com_ui_revoke_shared_image_error'),
        severity: NotificationSeverity.ERROR,
      });
    },
  });

  const confirmRevoke = useCallback(() => {
    if (revokeRow && !revokeMutation.isLoading) {
      revokeMutation.mutate({ shareId: revokeRow.shareId, file_id: revokeRow.file_id });
    }
  }, [revokeRow, revokeMutation]);

  const columns = useMemo<TableColumn<SharedImageRow, unknown>[]>(
    () => [
      {
        accessorKey: 'filename',
        header: localize('com_ui_name'),
        cell: ({ row }) => {
          const { filename, shareId, shareTitle } = row.original;
          return (
            <div className="flex flex-col gap-0.5">
              <span className="truncate text-sm">{filename}</span>
              <Link
                to={`/share/${shareId}`}
                target="_blank"
                rel="noopener noreferrer"
                className="group text-text-primary flex w-fit items-center gap-1 truncate text-xs underline decoration-1 underline-offset-2 hover:decoration-2"
              >
                <span className="truncate">
                  {shareTitle?.trim() || localize('com_ui_untitled')}
                </span>
                <ExternalLink
                  className="size-3 flex-shrink-0 opacity-70 group-hover:opacity-100"
                  aria-hidden="true"
                />
              </Link>
            </div>
          );
        },
        meta: { width: 55, isRowHeader: true },
      },
      {
        accessorKey: 'createdAt',
        header: localize('com_ui_date'),
        cell: ({ row }) => formatDate(row.original.createdAt?.toString() ?? '', false),
        meta: { width: 25, desktopOnly: true },
      },
      {
        id: 'actions',
        header: localize('com_ui_tools_kind_actions'),
        enableSorting: false,
        meta: { width: 20 },
        cell: ({ row }) => (
          <div className="flex items-center gap-2">
            <TooltipAnchor
              description={localize('com_ui_open_source_chat_new_tab')}
              render={
                <Button asChild variant="row-action" size="icon-sm">
                  <a
                    href={withBasePath(`/c/${row.original.conversationId}`)}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={localize('com_ui_open_source_chat_new_tab_title', {
                      title: row.original.shareTitle?.trim() || localize('com_ui_untitled'),
                    })}
                  >
                    <MessageSquare className="size-4" aria-hidden="true" />
                  </a>
                </Button>
              }
            />
            <TooltipAnchor
              description={localize('com_ui_revoke_shared_image_heading')}
              render={
                <Button
                  variant="row-action"
                  size="icon-sm"
                  onClick={() => {
                    setRevokeRow(row.original);
                    setIsRevokeOpen(true);
                  }}
                  aria-label={localize('com_ui_revoke_shared_image', {
                    title: row.original.filename,
                  })}
                >
                  <TrashIcon className="size-4" aria-hidden="true" />
                </Button>
              }
            />
          </div>
        ),
      },
    ],
    [localize],
  );

  return (
    <Row id="shared-images-label" label={localize('com_nav_shared_images')}>
      <OGDialog open={isOpen} onOpenChange={setIsOpen}>
        <OGDialogTrigger asChild onClick={() => setIsOpen(true)}>
          <Button aria-labelledby="shared-images-label" variant="outline">
            {localize('com_ui_manage')}
          </Button>
        </OGDialogTrigger>

        <OGDialogContent className="w-11/12 max-w-4xl">
          <OGDialogHeader>
            <OGDialogTitle>{localize('com_nav_shared_images')}</OGDialogTitle>
          </OGDialogHeader>
          {isLoading && <Spinner className="mx-auto h-6 w-6" />}
          {!isLoading && isError && (
            <p className="text-text-secondary py-6 text-center text-sm">
              {localize('com_ui_shared_images_load_error')}
            </p>
          )}
          {!isLoading && !isError && allImages.length === 0 && !hasNextPage && (
            <p className="text-text-secondary py-6 text-center text-sm">
              {localize('com_ui_shared_images_empty')}
            </p>
          )}
          {!isLoading && !isError && allImages.length === 0 && hasNextPage && (
            <Button variant="outline" disabled={isFetchingNextPage} onClick={handleFetchNextPage}>
              {localize(isFetchingNextPage ? 'com_ui_loading' : 'com_ui_load_more')}
            </Button>
          )}
          {!isLoading && !isError && allImages.length > 0 && (
            <VirtualizedDataTable
              columns={columns}
              data={allImages}
              getRowId={getRowId}
              className="max-h-[60vh] min-h-80 scrollbar-gutter-stable"
              hasNextPage={hasNextPage}
              isFetchingNextPage={isFetchingNextPage}
              fetchNextPage={handleFetchNextPage}
              isLoading={isLoading}
              config={{
                selection: { enableRowSelection: false, showCheckboxes: false },
                search: { enableSearch: false },
              }}
            />
          )}
        </OGDialogContent>
      </OGDialog>
      <OGDialog open={isRevokeOpen} onOpenChange={setIsRevokeOpen}>
        <OGDialogTemplate
          showCloseButton={false}
          title={localize('com_ui_revoke_shared_image_heading')}
          className="max-w-[28.125rem]"
          main={
            <div
              id="revoke-shared-image-dialog"
              className="flex w-full flex-col items-center gap-2"
            >
              <div className="grid w-full items-center gap-2">
                <Label htmlFor="dialog-confirm-revoke" className="text-left text-sm font-medium">
                  <Trans i18nKey="com_ui_revoke_shared_image_confirm" />
                </Label>
              </div>
            </div>
          }
          selection={
            <Button
              variant="destructive"
              onClick={confirmRevoke}
              disabled={revokeMutation.isLoading}
              aria-busy={revokeMutation.isLoading || undefined}
            >
              {revokeMutation.isLoading ? <Spinner /> : localize('com_ui_delete')}
            </Button>
          }
        />
      </OGDialog>
    </Row>
  );
}
