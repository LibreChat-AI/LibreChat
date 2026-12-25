import { useState } from 'react';
import { isInlineablePastedText } from '@librechat/chat';
import type { ExtendedFile } from '~/common';
import { useLocalize } from '~/hooks';

/** What a screen reader hears about the composer's uploads: that they started and that they are
 *  done. How far along each one is stays on its thumbnail or card. */
export default function useUploadStatus(files: Map<string, ExtendedFile>): string {
  const localize = useLocalize();
  const [batch, setBatch] = useState<{ ids: ReadonlySet<string>; busy: boolean }>(() => ({
    ids: new Set(),
    busy: false,
  }));
  const pending: string[] = [];
  files.forEach((file, id) => {
    if (file.progress < 1 && !isInlineablePastedText(file)) {
      pending.push(id);
    }
  });
  const busy = pending.length > 0;
  if (busy !== batch.busy || pending.some((id) => !batch.ids.has(id))) {
    /* Uploads that start while none is running are a batch of their own. */
    const earlier = batch.busy || !busy ? batch.ids : [];
    setBatch({ busy, ids: new Set([...earlier, ...pending]) });
  }
  if (busy) {
    return localize('com_ui_uploading_files', { count: pending.length });
  }
  /* A failed upload leaves the map, so a batch completed only if all of it is still attached. */
  const ids = Array.from(batch.ids);
  const finished = ids.length > 0 && ids.every((id) => files.has(id));
  return finished ? localize('com_ui_upload_complete') : '';
}
