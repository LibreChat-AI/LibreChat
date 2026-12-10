import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { QueryKeys } from 'librechat-data-provider';
import {
  Button,
  OGDialog,
  OGDialogContent,
  OGDialogDescription,
  OGDialogTitle,
  useLocalize,
} from '@librechat/client';
import type { ReactNode } from 'react';
import type { MessagePartsFilePreviewProps } from '../../react/host';
import type { ChatBackend } from '../../core/transport/backend';
import type { ChatRootProps } from './Root';
import { MessagePartsHostProvider, useMessagePartsHost } from '../../react/host';
import { backendId } from './backend';

type Load = NonNullable<ChatBackend['getFilePreview']>;

type PreviewProps = MessagePartsFilePreviewProps & {
  id: string;
  scope: readonly [number | undefined, string];
  load: Load;
};

function Preview({ id, scope, load, fileName, onOpenChange, triggerRef }: PreviewProps): ReactNode {
  const localize = useLocalize();
  const preview = useQuery({
    queryKey: [QueryKeys.filePreview, ...scope, id],
    queryFn: ({ signal }) => load(id, signal),
    cacheTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchInterval: (data, query) =>
      data?.status === 'pending' && query.state.status !== 'error' ? 2500 : false,
  });
  const failed = preview.isError || preview.data?.status === 'failed';
  return (
    <OGDialog open onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <OGDialogContent>
        <OGDialogTitle>{fileName}</OGDialogTitle>
        <OGDialogDescription>{localize('com_ui_preview_extracted_text')}</OGDialogDescription>
        {failed ? (
          <div role="alert" className="text-text-primary">
            <p>{localize('com_ui_preview_unavailable')}</p>
            <Button
              type="button"
              disabled={preview.isFetching}
              onClick={() => void preview.refetch()}
            >
              {localize('com_ui_retry')}
            </Button>
          </div>
        ) : preview.data?.status === 'ready' ? (
          preview.data.text ? (
            <pre className="text-text-primary break-words whitespace-pre-wrap">
              {preview.data.text}
            </pre>
          ) : (
            <p>{localize('com_ui_preview_unavailable')}</p>
          )
        ) : (
          <p role="status">{localize('com_ui_loading')}</p>
        )}
      </OGDialogContent>
    </OGDialog>
  );
}

export function FilePreviews({
  backend,
  sessionKey,
  children,
}: Pick<ChatRootProps, 'backend' | 'sessionKey' | 'children'>): ReactNode {
  const parent = useMessagePartsHost();
  const id = backendId(backend);
  const host = useMemo(() => {
    if (!backend?.getFilePreview || sessionKey == null) return parent;
    const load = backend.getFilePreview.bind(backend);
    return {
      ...parent,
      renderFilePreview: (props: MessagePartsFilePreviewProps) =>
        props.open && props.fileId ? (
          <Preview
            key={JSON.stringify([id, sessionKey, props.fileId])}
            {...props}
            id={props.fileId}
            load={load}
            scope={[id, sessionKey]}
          />
        ) : null,
    };
  }, [backend, id, sessionKey, parent]);
  return <MessagePartsHostProvider host={host}>{children}</MessagePartsHostProvider>;
}
