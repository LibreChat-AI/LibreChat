import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocalize } from '@librechat/client';
import { codeOutputDownload } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { MessagePartsFileLinkProps } from '../../react/host';
import type { ChatBackend } from '../../core/transport/backend';
import type { FilesHost } from '../../react/files';
import { getDownloadFilename, isHttpDownloadTarget, triggerDownload } from '../../core/download';
import { MessagePartsHostProvider, useMessagePartsHost } from '../../react/host';
import { FilesHostProvider, useFilesHost } from '../../react/files';
import { useMediaBase } from '../../react/parts/media';

export function Downloads({
  backend,
  children,
}: {
  backend: ChatBackend;
  children: ReactNode;
}): ReactNode {
  const parent = useFilesHost();
  const parts = useMessagePartsHost();
  const localize = useLocalize();
  const [failed, setFailed] = useState(false);
  const lifetime = useRef<AbortController>();
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, [backend]);
  const host = useMemo<FilesHost>(
    () => ({
      ...parent,
      useAttachmentDownload: (target) => (event) => {
        event.preventDefault();
        const signal = lifetime.current?.signal;
        if (!signal || signal.aborted) return;
        const name = getDownloadFilename(
          target.filename,
          target.fileId,
          target.source,
          target.type,
        );
        setFailed(false);
        if (isHttpDownloadTarget(target.href) && !(target.user && target.fileId)) {
          triggerDownload(target.href, name);
          return;
        }
        const download =
          target.user && target.fileId
            ? backend.downloadFile?.(target.user, target.fileId, signal)
            : backend.downloadCodeOutput?.(target.href, signal);
        if (!download) {
          setFailed(true);
          return;
        }
        void download.then(
          (blob) => {
            if (!signal.aborted) triggerDownload(URL.createObjectURL(blob), name);
          },
          () => {
            if (!signal.aborted) setFailed(true);
          },
        );
      },
    }),
    [backend, parent],
  );
  const renderers = useMemo(
    () => ({
      ...parts,
      renderFileLink: (props: MessagePartsFileLinkProps) =>
        parts.renderFileLink?.(props) ?? <FileLink {...props} />,
    }),
    [parts],
  );
  return (
    <FilesHostProvider host={host}>
      <MessagePartsHostProvider host={renderers}>{children}</MessagePartsHostProvider>
      {failed && (
        <p role="alert" className="text-text-primary">
          {localize('com_ui_download_error')}
        </p>
      )}
    </FilesHostProvider>
  );
}

function FileLink({
  href,
  filename,
  file_id,
  user,
  source,
  children,
}: MessagePartsFileLinkProps): ReactNode {
  const { useAttachmentDownload } = useFilesHost();
  const download = useAttachmentDownload({ href, filename, fileId: file_id, user, source });
  const base = useMediaBase();
  const target = isHttpDownloadTarget(href) ? href : codeOutputDownload(href, base);
  return (
    <a href={target ?? '#'} onClick={download} rel="noopener noreferrer">
      {children}
    </a>
  );
}
