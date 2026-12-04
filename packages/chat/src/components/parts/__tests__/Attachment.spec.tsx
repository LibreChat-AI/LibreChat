/**
 * @jest-environment jsdom
 */
import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import type { TAttachment } from 'librechat-data-provider';
import type { ReactElement } from 'react';
import type { FilesHost, AttachmentDownloadTarget } from '../../../react/files';
import { createMessagePartsHost } from '../../../__fixtures__/partsHost';
import { MessagePartsHostProvider } from '../../../react/host';
import Attachment, { AttachmentGroup } from '../Attachment';
import { FilesHostProvider } from '../../../react/files';
import { initEnglish } from '../../../__fixtures__/i18n';
import { HiddenAttachmentsContext } from '../media';

beforeAll(initEnglish);

const baseHost: FilesHost = {
  renderEndpointIcon: () => null,
  useDeleteFile: () => () => undefined,
  getPreviewUrl: () => undefined,
};

function file(overrides: Record<string, unknown> = {}): TAttachment {
  return {
    file_id: 'file-1',
    filename: 'results.zip',
    filepath: '/files/results.zip',
    type: 'execute_code',
    source: 'local',
    user: 'user-1',
    bytes: 2048,
    messageId: 'message-1',
    toolCallId: 'tool-1',
    ...overrides,
  } as TAttachment;
}

function renderRow(ui: ReactElement, host?: Partial<FilesHost>) {
  const tree = (
    <MessagePartsHostProvider host={createMessagePartsHost()}>{ui}</MessagePartsHostProvider>
  );
  if (host == null) {
    return render(tree);
  }
  return render(<FilesHostProvider host={{ ...baseHost, ...host }}>{tree}</FilesHostProvider>);
}

describe('Attachment', () => {
  it('draws a file row that a click leaves alone when no files host is mounted', () => {
    renderRow(<Attachment attachment={file()} />);

    const row = screen.getByRole('button', { name: 'results.zip' });
    fireEvent.click(row);

    expect(row).toBeInTheDocument();
  });

  it('hands the file to the host download hook and calls what it returns', () => {
    const download = jest.fn();
    const targets: AttachmentDownloadTarget[] = [];
    renderRow(<Attachment attachment={file()} />, {
      useAttachmentDownload: (target) => {
        targets.push(target);
        return download;
      },
    });

    fireEvent.click(screen.getByRole('button', { name: 'results.zip' }));

    expect(download).toHaveBeenCalledTimes(1);
    expect(targets[targets.length - 1]).toEqual({
      href: '/files/results.zip',
      filename: 'results.zip',
      fileId: 'file-1',
      user: 'user-1',
      source: 'local',
    });
  });

  it('draws the viewer the host names for a tool artifact', () => {
    renderRow(<Attachment attachment={file({ filename: 'report.html' })} />, {
      classifyAttachment: () => ({ kind: 'panel', artifactType: 'html' }),
      renderAttachmentArtifact: ({ artifact }) => (
        <div data-testid="viewer">{artifact.kind === 'panel' ? artifact.artifactType : ''}</div>
      ),
    });

    expect(screen.getByTestId('viewer')).toHaveTextContent('html');
    expect(screen.queryByRole('button', { name: 'report.html' })).not.toBeInTheDocument();
  });

  it('falls back to the file row when the host names no viewer', () => {
    renderRow(<Attachment attachment={file({ filename: 'report.html' })} />, {
      classifyAttachment: () => null,
    });

    expect(screen.getByRole('button', { name: 'report.html' })).toBeInTheDocument();
  });

  it('shows the download placeholder while the host reports a pending preview', () => {
    const { container } = renderRow(<Attachment attachment={file()} />, {
      useAttachmentPreview: () => ({ status: 'pending' }),
    });

    expect(screen.getByRole('button', { name: 'Download results.zip' })).toBeInTheDocument();
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
  });

  it('draws nothing for a file with no stored path', () => {
    const { container } = renderRow(<Attachment attachment={file({ filepath: '' })} />);

    expect(container).toBeEmptyDOMElement();
  });
});

describe('AttachmentGroup', () => {
  it('collapses several files behind one toggle that names them', () => {
    renderRow(
      <AttachmentGroup
        attachments={[file(), file({ file_id: 'file-2', filename: 'raw-data.zip' })]}
      />,
    );

    const toggle = screen.getByRole('button', { name: 'Show 2 files' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText(/results\.zip, raw-data\.zip/)).toBeInTheDocument();

    fireEvent.click(toggle);

    expect(screen.getByRole('button', { name: 'Hide 2 files' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });

  it('takes the collapsed files out of the tab order and the accessibility tree', () => {
    renderRow(
      <AttachmentGroup
        attachments={[file(), file({ file_id: 'file-2', filename: 'raw-data.zip' })]}
      />,
    );

    const toggle = screen.getByRole('button', { name: 'Show 2 files' });
    const folded = document.getElementById(
      toggle.getAttribute('aria-controls') ?? '',
    )?.firstElementChild;
    expect(folded).toHaveAttribute('aria-hidden', 'true');
    expect(folded).toHaveAttribute('inert');

    fireEvent.click(toggle);

    expect(folded).toHaveAttribute('aria-hidden', 'false');
    expect(folded).not.toHaveAttribute('inert');
  });

  it('draws one file without a toggle', () => {
    renderRow(<AttachmentGroup attachments={[file()]} />);

    expect(screen.queryByRole('button', { name: /files$/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'results.zip' })).toBeInTheDocument();
  });
});

describe('AttachmentGroup identity dedup', () => {
  it('collapses two attachments sharing a file identity into a single, non-folded row', () => {
    renderRow(
      <AttachmentGroup
        attachments={[
          file({ file_id: 'dup', filename: 'report.pptx' }),
          file({ file_id: 'dup', filename: 'report.pptx' }),
        ]}
      />,
    );

    expect(screen.queryByRole('button', { name: /^Show \d+ files$/ })).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'report.pptx' })).toHaveLength(1);
  });

  it('folds distinct identities only, using the last occurrence for a repeated identity', () => {
    renderRow(
      <AttachmentGroup
        attachments={[
          file({ file_id: 'dup', filename: 'old-name.zip' }),
          file({ file_id: 'other', filename: 'notes.zip' }),
          file({ file_id: 'dup', filename: 'new-name.zip' }),
        ]}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Show 2 files' }));

    expect(screen.getByRole('button', { name: 'new-name.zip' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'old-name.zip' })).not.toBeInTheDocument();
  });

  it('keeps id-less files with the same name but different filepaths as two rows', () => {
    renderRow(
      <AttachmentGroup
        attachments={[
          file({ file_id: undefined, filename: 'output.csv', filepath: '/uploads/a/output.csv' }),
          file({ file_id: undefined, filename: 'output.csv', filepath: '/uploads/b/output.csv' }),
        ]}
      />,
    );

    expect(screen.getByRole('button', { name: 'Show 2 files' })).toBeInTheDocument();
  });

  it('collapses id-less files sharing the same filepath into one row', () => {
    renderRow(
      <AttachmentGroup
        attachments={[
          file({ file_id: undefined, filename: 'output.csv', filepath: '/uploads/a/output.csv' }),
          file({ file_id: undefined, filename: 'output.csv', filepath: '/uploads/a/output.csv' }),
        ]}
      />,
    );

    expect(screen.queryByRole('button', { name: /^Show \d+ files$/ })).not.toBeInTheDocument();
  });
});

describe('stable tool outputs', () => {
  it('keeps an unchanged file row out of streaming parent renders', () => {
    const attachment = file();
    const classifyAttachment = jest.fn(() => null);
    const host = { ...baseHost, classifyAttachment };
    const frame = (files: TAttachment[]) => (
      <MessagePartsHostProvider host={createMessagePartsHost()}>
        <FilesHostProvider host={host}>
          <AttachmentGroup attachments={files} />
        </FilesHostProvider>
      </MessagePartsHostProvider>
    );
    const { rerender } = render(frame([attachment]));
    const calls = classifyAttachment.mock.calls.length;
    rerender(frame([attachment]));
    expect(classifyAttachment).toHaveBeenCalledTimes(calls);
    rerender(frame([{ ...attachment, filename: 'updated.zip' }]));
    expect(screen.getByRole('button', { name: 'updated.zip' })).toBeInTheDocument();
  });

  it('does not hide a painted image when its attachment metadata is replaced', () => {
    const attachment = file({ filename: 'chart.png', type: 'image/png', width: 100, height: 100 });
    const host = createMessagePartsHost({
      renderImage: ({ imagePath, altText }) => <img src={imagePath} alt={altText} />,
    });
    const frame = (value: TAttachment) => (
      <MessagePartsHostProvider host={host}>
        <AttachmentGroup attachments={[value]} />
      </MessagePartsHostProvider>
    );
    const { rerender } = render(frame(attachment));
    const image = screen.getByRole('img', { name: 'chart.png' });
    expect(image.parentElement).not.toHaveClass('opacity-0');
    rerender(frame({ ...attachment, bytes: 4000 }));
    expect(screen.getByRole('img', { name: 'chart.png' })).toBe(image);
    expect(image.parentElement).not.toHaveClass('opacity-0');
  });

  it('hides only files already rendered at the stable parent', () => {
    const first = file();
    const second = file({ file_id: 'second', filename: 'second.zip' });
    renderRow(
      <HiddenAttachmentsContext.Provider value={new Set([first])}>
        <AttachmentGroup attachments={[first, second]} />
        <Attachment attachment={first} />
      </HiddenAttachmentsContext.Provider>,
    );
    expect(screen.queryByRole('button', { name: 'results.zip' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'second.zip' })).toBeInTheDocument();
  });
});

describe('Attachment preview routing', () => {
  const download = jest.fn();
  const downloadHost: Partial<FilesHost> = { useAttachmentDownload: () => download };

  function renderPreviewRow(attachment: TAttachment) {
    const host = createMessagePartsHost({
      renderFilePreview: ({ open, fileName }) =>
        open ? <div data-testid="preview-dialog">{fileName}</div> : null,
    });
    return render(
      <FilesHostProvider host={{ ...baseHost, ...downloadHost }}>
        <MessagePartsHostProvider host={host}>
          <Attachment attachment={attachment} />
        </MessagePartsHostProvider>
      </FilesHostProvider>,
    );
  }

  const pdf = (overrides: Record<string, unknown> = {}) =>
    file({
      filename: 'report.pdf',
      filepath: '/uploads/report.pdf',
      type: 'application/pdf',
      source: 'local',
      ...overrides,
    });

  // A download-fallback code output (oversized, or no storage strategy): no `file_id`, `source`
  // or `type`, only a filename and a session-scoped `filepath`.
  const fallback = (overrides: Record<string, unknown> = {}) =>
    file({
      file_id: undefined,
      source: undefined,
      type: undefined,
      filename: 'report.pdf',
      filepath: '/api/files/code/download/session-1/output-1',
      ...overrides,
    });

  beforeEach(() => download.mockReset());

  it('opens the preview dialog for a persisted PDF instead of downloading', () => {
    renderPreviewRow(pdf());
    fireEvent.click(screen.getByRole('button', { name: 'report.pdf' }));
    expect(screen.getByTestId('preview-dialog')).toHaveTextContent('report.pdf');
    expect(download).not.toHaveBeenCalled();
  });

  it('opens the preview dialog for a download-fallback PDF with no file_id or source', () => {
    renderPreviewRow(fallback());
    fireEvent.click(screen.getByRole('button', { name: 'report.pdf' }));
    expect(screen.getByTestId('preview-dialog')).toHaveTextContent('report.pdf');
    expect(download).not.toHaveBeenCalled();
  });

  it('downloads a non-previewable download-fallback file', () => {
    renderPreviewRow(
      fallback({
        filename: 'archive.zip',
        filepath: '/api/files/code/download/session-1/output-2',
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'archive.zip' }));
    expect(download).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('preview-dialog')).not.toBeInTheDocument();
  });
});
