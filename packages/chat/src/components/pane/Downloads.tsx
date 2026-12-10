import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocalize } from '@librechat/client';
import type { ReactNode } from 'react';
import type { ChatBackend } from '../../core/transport/backend';
import type { FilesHost } from '../../react/files';
import { getDownloadFilename, isHttpDownloadTarget, triggerDownload } from '../../core/download';
import { FilesHostProvider, useFilesHost } from '../../react/files';

export function Downloads({
  backend,
  children,
}: {
  backend: ChatBackend;
  children: ReactNode;
}): ReactNode {
  const parent = useFilesHost();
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
        const name = getDownloadFilename(target.filename, target.fileId, target.source);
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
  return (
    <FilesHostProvider host={host}>
      {children}
      {failed && (
        <p role="alert" className="text-text-primary">
          {localize('com_ui_download_error')}
        </p>
      )}
    </FilesHostProvider>
  );
}
