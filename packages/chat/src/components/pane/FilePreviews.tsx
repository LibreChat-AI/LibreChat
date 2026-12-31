import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { QueryKeys } from 'librechat-data-provider';
import {
  ErrorCard,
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
import { useRetryLoad } from '../../react/retry';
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
  const failure = useRetryLoad({
    isError: failed,
    error: preview.error,
    isFetching: preview.isFetching,
    active: preview.data?.status !== 'ready',
    scope: JSON.stringify([...scope, id]),
    retry: () => preview.refetch({ cancelRefetch: false }),
    didFail: (result) => {
      const res = result as { isError?: boolean; data?: { status?: string } } | undefined;
      return res?.isError === true || res?.data?.status === 'failed';
    },
  });
  let content: ReactNode;
  if (failure.visible) {
    content = (
      <ErrorCard
        inline
        message={localize('com_files_load_failed')}
        manualRetryFailed={failure.manualRetryFailed}
        action={failure.action(localize('com_ui_retry'))}
      />
    );
  } else if (preview.data?.status !== 'ready') {
    content = <p role="status">{localize('com_ui_loading')}</p>;
  } else if (preview.data.text) {
    content = (
      <pre className="text-text-primary break-words whitespace-pre-wrap">{preview.data.text}</pre>
    );
  } else {
    content = <p>{localize('com_ui_preview_unavailable')}</p>;
  }
  return (
    <OGDialog open onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <OGDialogContent>
        <OGDialogTitle>{fileName}</OGDialogTitle>
        <OGDialogDescription>{localize('com_ui_preview_extracted_text')}</OGDialogDescription>
        {content}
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
