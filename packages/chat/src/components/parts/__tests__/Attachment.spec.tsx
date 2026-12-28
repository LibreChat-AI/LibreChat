/**
 * @jest-environment jsdom
 */
import React from 'react';
import { act, render, screen, fireEvent } from '@testing-library/react';
import type { TAttachment } from 'librechat-data-provider';
import type { ReactElement } from 'react';
import type { FilesHost, AttachmentDownloadTarget } from '../../../react/files';
import { createReplyMemories, ReplyContext } from '../../../react/parts/memory';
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
      type: 'execute_code',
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

  it('unfolds one of two rows that hold the same files', () => {
    const reply = { memory: createReplyMemories().read('answer'), keyAt: String };
    const row = (toolCallId: string) => [
      file({ toolCallId }),
      file({ toolCallId, file_id: 'file-2', filename: 'raw-data.zip' }),
    ];
    renderRow(
      <ReplyContext.Provider value={reply}>
        <AttachmentGroup attachments={row('tool-1')} />
        <AttachmentGroup attachments={row('tool-2')} />
      </ReplyContext.Provider>,
    );

    fireEvent.click(screen.getAllByRole('button', { name: 'Show 2 files' })[0]);

    expect(screen.getByRole('button', { name: 'Show 2 files' })).toBeInTheDocument();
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

describe('attachment settle lifecycle and reduced motion', () => {
  const realMatchMedia = window.matchMedia;
  const mockReducedMotion = (reduced: boolean) => {
    window.matchMedia = ((query: string) =>
      ({
        matches: query === '(prefers-reduced-motion: reduce)' && reduced,
        media: query,
        onchange: null,
        addListener: jest.fn(),
        removeListener: jest.fn(),
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
        dispatchEvent: jest.fn(),
      }) as unknown as MediaQueryList) as typeof window.matchMedia;
  };

  afterEach(() => {
    window.matchMedia = realMatchMedia;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('transitions entering -> settling -> settled on guarded transitionend without transition-all', () => {
    mockReducedMotion(false);
    const rafQueue: FrameRequestCallback[] = [];
    jest.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    jest.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);

    const { container } = renderRow(<Attachment attachment={file()} />);
    const wrapper = container.querySelector('.attachment-settle') as HTMLElement;
    expect(wrapper).not.toBeNull();
    expect(wrapper).toHaveAttribute('data-settle', 'entering');
    expect(wrapper.className).not.toContain('transition-all');

    // Double-rAF moves from entering to settling.
    act(() => {
      rafQueue.shift()?.(16);
      rafQueue.shift()?.(32);
    });
    expect(wrapper).toHaveAttribute('data-settle', 'settling');

    const dispatchTransitionEnd = (target: HTMLElement, propertyName: string) => {
      const event = Object.assign(new Event('transitionend', { bubbles: true }), {
        propertyName,
      });
      fireEvent(target, event);
    };

    // Child transitionend bubbling must NOT settle the wrapper early.
    const button = screen.getByRole('button', { name: 'results.zip' });
    dispatchTransitionEnd(button, 'opacity');
    expect(wrapper).toHaveAttribute('data-settle', 'settling');

    // Unrelated property on wrapper must NOT settle it either.
    dispatchTransitionEnd(wrapper, 'background-color');
    expect(wrapper).toHaveAttribute('data-settle', 'settling');

    // Own opacity/transform transitionend clears transient settle state.
    dispatchTransitionEnd(wrapper, 'opacity');
    expect(wrapper).not.toHaveAttribute('data-settle');
    expect(wrapper.className).not.toContain('transition-all');
  });

  it('settles cleanly on transitioncancel or bounded fallback timer and cancels timers on unmount', () => {
    jest.useFakeTimers();
    mockReducedMotion(false);
    const rafQueue: FrameRequestCallback[] = [];
    jest.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    const cancelSpy = jest
      .spyOn(window, 'cancelAnimationFrame')
      .mockImplementation(() => undefined);

    const { container, unmount } = renderRow(
      <Attachment
        attachment={file({
          filename: 'metrics.json',
          text: '{"ok":true}',
        })}
      />,
    );
    const wrapper = container.querySelector('.attachment-settle') as HTMLElement;
    expect(wrapper).toHaveAttribute('data-settle', 'entering');

    act(() => {
      rafQueue.shift()?.(16);
      rafQueue.shift()?.(32);
    });
    expect(wrapper).toHaveAttribute('data-settle', 'settling');

    act(() => {
      jest.advanceTimersByTime(300);
    });
    expect(wrapper).not.toHaveAttribute('data-settle');
    unmount();

    // Unmounting mid-entering cancels queued animation frame cleanly, and a
    // paused-rAF entering attachment still settles via the bounded fallback timer.
    const second = renderRow(<Attachment attachment={file()} />);
    const secondWrapper = second.container.querySelector('.attachment-settle') as HTMLElement;
    expect(secondWrapper).toHaveAttribute('data-settle', 'entering');
    act(() => {
      secondWrapper.dispatchEvent(new Event('transitioncancel', { bubbles: false }));
    });
    expect(secondWrapper).not.toHaveAttribute('data-settle');
    second.unmount();

    const third = renderRow(<Attachment attachment={file({ file_id: 'paused-raf' })} />);
    const thirdWrapper = third.container.querySelector('.attachment-settle') as HTMLElement;
    expect(thirdWrapper).toHaveAttribute('data-settle', 'entering');
    act(() => {
      jest.advanceTimersByTime(300);
    });
    expect(thirdWrapper).not.toHaveAttribute('data-settle');
    third.unmount();

    const fourth = renderRow(<Attachment attachment={file({ file_id: 'unmount-entering' })} />);
    expect(fourth.container.querySelector('.attachment-settle')).toHaveAttribute(
      'data-settle',
      'entering',
    );
    cancelSpy.mockClear();
    fourth.unmount();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });

  it('settles immediately when a pending preview changes status mid-settle (failed/retry/ready)', () => {
    mockReducedMotion(false);
    let status: 'pending' | 'failed' | 'ready' = 'pending';
    const host: Partial<FilesHost> = {
      useAttachmentPreview: () => ({
        status,
        previewError: status === 'failed' ? 'Preview failed' : undefined,
      }),
    };
    const attachment = file({ filename: 'deck.pptx' });
    const frame = () => (
      <FilesHostProvider host={{ ...baseHost, ...host }}>
        <MessagePartsHostProvider host={createMessagePartsHost()}>
          <Attachment attachment={attachment} />
        </MessagePartsHostProvider>
      </FilesHostProvider>
    );

    const { container, rerender } = render(frame());
    const wrapper = container.querySelector('.attachment-settle') as HTMLElement;
    expect(wrapper).toHaveAttribute('data-settle', 'entering');

    status = 'failed';
    rerender(frame());
    expect(container.querySelector('.attachment-settle')).not.toHaveAttribute('data-settle');

    status = 'ready';
    rerender(frame());
    expect(container.querySelector('.attachment-settle')).not.toHaveAttribute('data-settle');
    expect(screen.getByRole('button', { name: 'deck.pptx' })).toBeInTheDocument();
  });

  it('renders immediately settled under prefers-reduced-motion without animations', () => {
    mockReducedMotion(true);
    const { container } = renderRow(
      <>
        <Attachment attachment={file()} />
        <Attachment
          attachment={file({
            file_id: 'text-1',
            filename: 'notes.json',
            text: '{"a":1}',
          })}
        />
        <AttachmentGroup
          attachments={[
            file({ file_id: 'g-1', filename: 'a.zip' }),
            file({ file_id: 'g-2', filename: 'b.zip' }),
          ]}
        />
      </>,
    );

    const settles = container.querySelectorAll('.attachment-settle');
    expect(settles.length).toBeGreaterThanOrEqual(4);
    for (const node of Array.from(settles)) {
      expect(node).not.toHaveAttribute('data-settle');
      expect(node.className).not.toContain('transition-all');
    }

    // Group disclosure chevron also honors reduced motion.
    const chevron = container.querySelector('svg.lucide-chevron-down');
    expect(chevron?.getAttribute('class')).toContain('motion-reduce:transition-none');
  });

  it('shows dropped A2A returned files visibly with localized reasons alongside saved files', () => {
    renderRow(
      <AttachmentGroup
        attachments={[
          file({ file_id: 'saved-1', filename: 'report-a.txt' }),
          {
            type: 'a2a_dropped_file' as unknown as TAttachment['type'],
            filename: 'report-b.txt',
            droppedReason: 'total_limit',
            conversationId: 'c1',
            messageId: 'm1',
            toolCallId: 'tc1',
          } as TAttachment,
          {
            type: 'a2a_dropped_file' as unknown as TAttachment['type'],
            filename: 'huge.zip',
            droppedReason: 'too_large',
            conversationId: 'c1',
            messageId: 'm1',
            toolCallId: 'tc1',
          } as TAttachment,
          {
            type: 'a2a_dropped_file' as unknown as TAttachment['type'],
            filename: 'broken.bin',
            droppedReason: 'store_failed',
            conversationId: 'c1',
            messageId: 'm1',
            toolCallId: 'tc1',
          } as TAttachment,
          {
            type: 'a2a_dropped_file' as unknown as TAttachment['type'],
            filename: 'app.exe',
            droppedReason: 'type_not_allowed',
            conversationId: 'c1',
            messageId: 'm1',
            toolCallId: 'tc1',
          } as TAttachment,
          {
            type: 'a2a_dropped_file' as unknown as TAttachment['type'],
            filename: 'missing.pdf',
            droppedReason: 'fetch_failed',
            conversationId: 'c1',
            messageId: 'm1',
            toolCallId: 'tc1',
          } as TAttachment,
        ]}
      />,
    );

    expect(screen.getByRole('button', { name: 'report-a.txt' })).toBeInTheDocument();
    expect(screen.getByText('report-b.txt')).toHaveAttribute('title', 'report-b.txt');
    expect(screen.getByText('Not saved, total file size limit exceeded')).toBeInTheDocument();
    expect(screen.getByText('huge.zip')).toBeInTheDocument();
    expect(screen.getByText('Not saved, file is too large')).toBeInTheDocument();
    expect(screen.getByText('broken.bin')).toBeInTheDocument();
    expect(screen.getByText('Not saved, something went wrong')).toBeInTheDocument();
    expect(screen.getByText('app.exe')).toBeInTheDocument();
    expect(screen.getByText('Not saved, file type not allowed')).toBeInTheDocument();
    expect(screen.getByText('missing.pdf')).toBeInTheDocument();
    expect(screen.getByText('Not saved, could not be fetched')).toBeInTheDocument();
  });
});
