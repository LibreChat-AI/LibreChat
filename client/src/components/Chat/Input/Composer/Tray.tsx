import { memo, useMemo } from 'react';
import { LiveStatus } from '@librechat/client';
import { ComposerTray } from '@librechat/chat/components';
import type { ComposerTrayProps } from '@librechat/chat/components';
import type { TConversation } from 'librechat-data-provider';
import { useFileHandlingNoChatContext } from '~/hooks';
import useUploadStatus from './useUploadStatus';

interface TrayProps extends Omit<ComposerTrayProps, 'abortUpload'> {
  conversation: TConversation | null;
}

/** The chat package's staged-context tray, fed the app's upload stack. */
function Tray({ conversation, ...props }: TrayProps) {
  const { abortUpload, pdfRoute } = useFileHandlingNoChatContext(undefined, {
    index: props.index,
    files: props.files,
    setFiles: props.setFiles,
    setFilesLoading: props.setFilesLoading,
    conversation,
  });

  const files = useMemo(() => {
    let result = props.files;
    for (const [id, file] of props.files) {
      if (!file.pdfGaps) continue;
      const llmDeliveryPath = pdfRoute(file);
      if (llmDeliveryPath === file.llmDeliveryPath) continue;
      if (result === props.files) result = new Map(result);
      result.set(id, { ...file, llmDeliveryPath });
    }
    return result;
  }, [props.files, pdfRoute]);
  const uploadStatus = useUploadStatus(props.files);

  return (
    <>
      <LiveStatus message={uploadStatus} />
      <ComposerTray
        {...props}
        files={files}
        abortUpload={abortUpload}
        resetKey={conversation?.conversationId ?? undefined}
      />
    </>
  );
}

export default memo(Tray);
