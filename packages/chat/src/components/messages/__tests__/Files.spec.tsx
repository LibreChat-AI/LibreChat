/**
 * @jest-environment jsdom
 */
import { FileContext } from 'librechat-data-provider';
import { fireEvent, render, screen } from '@testing-library/react';
import type { TFile, TMessage } from 'librechat-data-provider';
import type { MessagePartsImageProps, MessagePartsFilePreviewProps } from '../../../react/host';
import { cachePreview, removePreviewEntry } from '../../../core/previewCache';
import { createMessagePartsHost } from '../../../__fixtures__/partsHost';
import { MessagePartsHostProvider } from '../../../react/host';
import { initEnglish } from '../../../__fixtures__/i18n';
import MessageFiles from '../Files';

beforeAll(initEnglish);

const image: TFile = {
  user: 'owner',
  bytes: 1024,
  embedded: false,
  object: 'file',
  usage: 0,
  file_id: 'image',
  filename: 'screenshot.png',
  type: 'image/png',
  filepath: '/images/screenshot.png',
  preview: '/images/preview.png',
  width: 1024,
  height: 768,
};

function renderFiles(files?: TMessage['files'], fileMap?: Record<string, TFile>, shareId?: string) {
  const renderImage = jest.fn(({ altText }: MessagePartsImageProps) => <img alt={altText} />);
  const renderFilePreview = jest.fn(
    ({ open, onOpenChange, fileName, deliveryPath }: MessagePartsFilePreviewProps) =>
      open ? (
        <button onClick={() => onOpenChange(false)} data-delivery-path={deliveryPath}>
          {fileName} preview
        </button>
      ) : null,
  );
  const host = createMessagePartsHost({
    useFileMap: () => fileMap,
    useShare: () => ({ shareId }),
    renderImage,
    renderFilePreview,
  });
  const result = render(
    <MessagePartsHostProvider host={host}>
      <MessageFiles files={files} />
    </MessagePartsHostProvider>,
  );
  return { ...result, renderImage, renderFilePreview };
}

describe('MessageFiles', () => {
  it('reuses normal chat image presentation and preview metadata', () => {
    const { renderImage } = renderFiles([image]);
    expect(renderImage).toHaveBeenCalledWith({
      alignRight: true,
      className: 'border-surface-user-message mt-0 shadow-none',
      imagePath: image.preview,
      fallbackPath: undefined,
      width: image.width,
      height: image.height,
      altText: image.filename,
      fileId: image.file_id,
      context: undefined,
      fileType: image.type,
      watermark: undefined,
    });
  });

  describe('with the sender’s own copy of the picture at hand', () => {
    const sent = { ...image, preview: undefined };
    beforeEach(() => cachePreview('image', 'blob:local'));
    afterEach(() => removePreviewEntry('image'));

    it('draws that copy, through every address the server gives the file', () => {
      const { renderImage } = renderFiles([sent]);
      expect(renderImage).toHaveBeenLastCalledWith(
        expect.objectContaining({ imagePath: 'blob:local', fallbackPath: image.filepath }),
      );
      const renewed = renderFiles([{ ...sent, filepath: 'https://files.test/a.png?sig=2' }]);
      expect(renewed.renderImage).toHaveBeenLastCalledWith(
        expect.objectContaining({ imagePath: 'blob:local' }),
      );
    });

    it('draws the stored file on a shared page and once the copy is gone', () => {
      expect(renderFiles([sent], undefined, 'share-1').renderImage).toHaveBeenLastCalledWith(
        expect.objectContaining({ imagePath: image.filepath }),
      );
      removePreviewEntry('image');
      expect(renderFiles([sent]).renderImage).toHaveBeenLastCalledWith(
        expect.objectContaining({ imagePath: image.filepath }),
      );
    });
  });

  it.each([
    ['missing dimensions', { width: undefined, height: undefined }],
    ['partial width only', { width: 800, height: undefined }],
    ['partial height only', { width: undefined, height: 600 }],
    ['zero dimensions', { width: 0, height: 600 }],
    ['negative dimensions', { width: -100, height: 400 }],
    ['NaN dimensions', { width: Number.NaN, height: 400 }],
  ])(
    'leaves width and height undefined instead of fabricating 1080x1920 for %s',
    (_label, dims) => {
      const { renderImage } = renderFiles([{ ...image, ...dims }]);
      expect(renderImage).toHaveBeenCalledWith({
        alignRight: true,
        className: 'border-surface-user-message mt-0 shadow-none',
        imagePath: image.preview,
        fallbackPath: undefined,
        width: undefined,
        height: undefined,
        altText: image.filename,
        fileId: image.file_id,
        context: undefined,
        fileType: image.type,
        watermark: undefined,
      });
    },
  );

  it('passes generated image context so the card can show an AI label', () => {
    const { renderImage } = renderFiles([{ ...image, context: FileContext.image_generation }]);
    expect(renderImage).toHaveBeenCalledWith(
      expect.objectContaining({ fileId: image.file_id, context: FileContext.image_generation }),
    );
  });

  it('passes a saved watermark so the card can restore the chosen label', () => {
    const watermark = { enabled: true, color: 'black', size: 'small' };
    const { renderImage } = renderFiles([
      { ...image, context: FileContext.image_generation, watermark } as TFile,
    ]);
    expect(renderImage).toHaveBeenCalledWith(expect.objectContaining({ watermark }));
  });

  it('opens and closes extracted-image previews hydrated from the owner cache', () => {
    const { renderImage } = renderFiles([image], {
      image: { ...image, llmDeliveryPath: 'text' },
    });
    expect(renderImage).not.toHaveBeenCalled();
    const file = screen.getByRole('button', { name: image.filename });
    expect(file).toHaveClass('border-surface-user-message', 'max-w-full', 'bg-transparent');
    fireEvent.click(file);
    const preview = screen.getByRole('button', { name: `${image.filename} preview` });
    expect(preview).toHaveAttribute('data-delivery-path', 'text');
    fireEvent.click(preview);
    expect(preview).not.toBeInTheDocument();
  });

  it('does not hydrate shared attachments from the signed-in viewer cache', () => {
    renderFiles([image], { image: { ...image, llmDeliveryPath: 'text' } }, 'share-1');
    expect(screen.getByRole('img', { name: image.filename })).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('keeps persisted extracted-image metadata on reload and share', () => {
    renderFiles([{ ...image, llmDeliveryPath: 'text' }], undefined, 'share-1');
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: image.filename }));
    expect(screen.getByRole('button', { name: `${image.filename} preview` })).toHaveAttribute(
      'data-delivery-path',
      'text',
    );
  });

  it.each([undefined, []])('renders nothing when files are %s', (files) => {
    const { container, renderImage, renderFilePreview } = renderFiles(files);
    expect(container).toBeEmptyDOMElement();
    expect(renderImage).not.toHaveBeenCalled();
    expect(renderFilePreview).not.toHaveBeenCalled();
  });
});
