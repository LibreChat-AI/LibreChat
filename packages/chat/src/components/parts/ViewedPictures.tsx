import { memo } from 'react';
import type { TAttachment, TAttachmentMetadata, TFile } from 'librechat-data-provider';
import type { MemoExoticComponent, ReactElement } from 'react';
import { renderImage as defaultRenderImage } from '../renderers';
import { attachmentFileKey } from '../../core/attachments';
import { useMessagePartsHost } from '../../react/host';
import { sameItems } from '../../core/same';

interface ViewedPicturesProps {
  pictures: readonly TAttachment[];
}

/** Whether a file is the copy of a picture that an agent looked at. */
export function isViewedPicture(attachment: TAttachment): boolean {
  return attachment.viewed === true && Boolean(attachment.filepath);
}

/** What an agent looked at, small and side by side, each picture once. A click opens it large. */
function ViewedPictures({ pictures }: ViewedPicturesProps): ReactElement {
  const { renderImage = defaultRenderImage } = useMessagePartsHost();
  const byFile = new Map(pictures.map((picture) => [attachmentFileKey(picture), picture]));
  return (
    <div className="my-2 flex flex-wrap items-center gap-2" data-testid="viewed-pictures">
      {[...byFile].map(([key, picture]) => {
        const { originalName, filename, filepath, width, height } = picture as TFile &
          TAttachmentMetadata;
        return (
          <div key={key} className="min-w-0">
            {renderImage({
              altText: originalName ?? filename ?? '',
              imagePath: filepath,
              width,
              height,
              thumbnail: true,
            })}
          </div>
        );
      })}
    </div>
  );
}

/** The list is gathered anew with every part that streams; the same files draw nothing new. */
const Memoized: MemoExoticComponent<typeof ViewedPictures> = memo(ViewedPictures, (a, b) =>
  sameItems(a.pictures, b.pictures),
);
export default Memoized;
