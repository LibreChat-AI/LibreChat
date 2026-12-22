import type { TMessage } from 'librechat-data-provider';
import type { ReactElement } from 'react';
import { useFilesHost } from '../../react/files';
import MessageFiles from '../messages/Files';

/** A stored prompt's or reply's files, which download through the panel's authenticated backend. */
export function StoredFiles({ files }: { files: TMessage['files'] }): ReactElement {
  const { useAttachmentDownload } = useFilesHost();
  return (
    <>
      {files?.map((file, index) => (
        <StoredFile key={file.file_id ?? index} file={file} useDownload={useAttachmentDownload} />
      ))}
    </>
  );
}

function StoredFile({
  file,
  useDownload,
}: {
  file: NonNullable<TMessage['files']>[number];
  useDownload: ReturnType<typeof useFilesHost>['useAttachmentDownload'];
}): ReactElement {
  const download = useDownload({
    href: file.filepath ?? '',
    filename: file.filename ?? '',
    fileId: file.file_id,
    user: file.user,
    source: file.source,
  });
  return <MessageFiles files={[file]} onOpen={(_file, event) => download(event)} />;
}
