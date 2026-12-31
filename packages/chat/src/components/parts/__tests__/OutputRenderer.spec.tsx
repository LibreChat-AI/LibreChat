/**
 * @jest-environment jsdom
 */
import React from 'react';
import copy from 'copy-to-clipboard';
import { fireEvent, render, screen } from '@testing-library/react';
import { formatLostCall, ImageDelivery, LostCallReason } from 'librechat-data-provider';
import {
  ToolContentPendingContext,
  ToolDisclosureKeyContext,
} from '../../../react/parts/disclosure';
import { createReplyMemories, ReplyContext } from '../../../react/parts/memory';
import { imageVerdict, isError } from '../../../core/parts/output';
import { initEnglish } from '../../../__fixtures__/i18n';
import OutputRenderer from '../OutputRenderer';

jest.mock('../CopyButton', () => ({
  __esModule: true,
  default: ({
    onClick,
    className,
    disabled,
  }: {
    onClick: () => void;
    className?: string;
    disabled?: boolean;
  }) => (
    <button
      type="button"
      data-testid="copy-output"
      className={className}
      onClick={onClick}
      disabled={disabled}
    />
  ),
}));

jest.mock('copy-to-clipboard', () => jest.fn());

beforeAll(initEnglish);

describe('OutputRenderer', () => {
  beforeEach(() => {
    (copy as jest.Mock).mockClear();
  });

  it.each<[string, string]>([
    [
      LostCallReason.undelivered,
      'This call ended before your answer reached it. The tool may have done part of its work.',
    ],
    [
      LostCallReason.unanswered,
      'This call ended because nobody answered its question in time. The tool may have done part of its work.',
    ],
    [
      'because LibreChat is restarting',
      'This call ended without a result. The tool may have done part of its work.',
    ],
  ])('tells the reader of a call that ended %s, not what the model is told', (reason, text) => {
    const written = formatLostCall('travel', 'book', reason);
    const { rerender } = render(
      <OutputRenderer text={`Error: [book_mcp_travel] tool call failed: ${written}`} />,
    );
    expect(screen.getByText(text)).toBeVisible();
    expect(screen.queryByText(/Do not call it again/)).not.toBeInTheDocument();
    /** A result that only quotes such a text is shown as it is. */
    rerender(<OutputRenderer text={written} />);
    expect(screen.getByText(written)).toBeVisible();
  });

  it.each<[string, string, RegExp]>([
    [ImageDelivery.failed, 'com_ui_image_not_saved', /No image was shown/],
    [ImageDelivery.partial, 'com_ui_image_partial_save', /Some images could not be saved/],
  ])('localizes the row and detail for %s without model instructions', (prefix, key, detail) => {
    const output =
      prefix +
      'Do not retry the tool automatically.\ngenerated_image_id: id\n\nTicket 123 created\n\nOpen';
    expect(imageVerdict(output, (name) => name)).toBe(key);
    render(<OutputRenderer text={output} />);
    expect(screen.getByText(detail)).toBeVisible();
    expect(screen.getByText('Ticket 123 created Open')).toBeVisible();
    expect(screen.queryByText(/Do not retry|generated_image_id/)).not.toBeInTheDocument();
  });

  it('pins the copy control to the top corner and keeps text clear of it', () => {
    render(<OutputRenderer text={'First line\nSecond line'} />);

    const copyButton = screen.getByTestId('copy-output');
    expect(copyButton).toHaveClass('no-touch:group-hover/copy:opacity-100');
    expect(copyButton.parentElement).toHaveClass('group/copy', 'relative');
    expect(screen.getByText(/First line/).closest('pre')).toHaveClass('pe-6');
  });

  it('copies original bytes when a code result has been formatted for display', () => {
    const raw = 'stdout:\n{"ok":true}';
    render(<OutputRenderer text={'stdout:\n{\n  "ok": true\n}'} copyText={raw} />);
    fireEvent.click(screen.getByTestId('copy-output'));
    expect(copy).toHaveBeenCalledWith(raw, { format: 'text/plain' });
  });

  it('will not copy a server preview before the stored output arrives', () => {
    render(
      <ToolContentPendingContext.Provider value={true}>
        <OutputRenderer text={'head\n…\ntail'} copyText={'head\n…\ntail'} />
      </ToolContentPendingContext.Provider>,
    );
    const button = screen.getByTestId('copy-output');
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(copy).not.toHaveBeenCalled();
  });

  it('renders long output in full with no show more toggle', () => {
    const text = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n');
    const { unmount } = render(<OutputRenderer text={text} />);
    expect(screen.getByText(/line 1/).textContent?.split('\n')).toHaveLength(30);
    expect(screen.queryByText('Show more')).not.toBeInTheDocument();
    unmount();

    render(<OutputRenderer text={text} variant="terminal" />);
    const pre = screen.getByText(/line 30/);
    expect(pre.textContent).toBe(text);
    expect(pre).toHaveClass('max-h-[18.75rem]', 'overflow-auto');
    expect(screen.queryByText('Show more')).not.toBeInTheDocument();
  });

  it('opens terminal output on its last lines and default output on its first', () => {
    const text = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n');
    const scrollHeight = jest
      .spyOn(HTMLElement.prototype, 'scrollHeight', 'get')
      .mockReturnValue(900);
    try {
      const { unmount } = render(<OutputRenderer text={text} variant="terminal" />);
      expect(screen.getByText(/line 30/).scrollTop).toBe(900);
      unmount();

      render(<OutputRenderer text={text} />);
      expect(screen.getByText(/line 30/).scrollTop).toBe(0);
    } finally {
      scrollHeight.mockRestore();
    }
  });

  it('stops following streamed terminal output once the reader scrolls up', () => {
    const lines = (count: number) =>
      Array.from({ length: count }, (_, i) => `line ${i + 1}`).join('\n');
    const scrollHeight = jest
      .spyOn(HTMLElement.prototype, 'scrollHeight', 'get')
      .mockReturnValue(900);
    const clientHeight = jest
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockReturnValue(300);
    try {
      const { rerender } = render(<OutputRenderer text={lines(30)} variant="terminal" />);
      const pre = screen.getByText(/line 30/);
      expect(pre.scrollTop).toBe(900);

      pre.scrollTop = 100;
      fireEvent.scroll(pre);
      rerender(<OutputRenderer text={lines(40)} variant="terminal" />);
      expect(pre.scrollTop).toBe(100);

      pre.scrollTop = 600;
      fireEvent.scroll(pre);
      rerender(<OutputRenderer text={lines(50)} variant="terminal" />);
      expect(pre.scrollTop).toBe(900);
    } finally {
      scrollHeight.mockRestore();
      clientHeight.mockRestore();
    }
  });

  it('opens the error details of one output of a card at a time', () => {
    const failure = 'Error: [search] tool call failed: unavailable';
    const reply = { memory: createReplyMemories().read('answer'), keyAt: String };
    render(
      <ReplyContext.Provider value={reply}>
        <ToolDisclosureKeyContext.Provider value="call">
          <OutputRenderer name="result" text={failure} />
          <OutputRenderer name="error" text={failure} />
        </ToolDisclosureKeyContext.Provider>
      </ReplyContext.Provider>,
    );
    fireEvent.click(screen.getAllByRole('button', { name: 'Details' })[0]);
    expect(screen.getAllByText(failure)).toHaveLength(1);
  });

  it('keeps whitespace-only terminal output', () => {
    const { container } = render(<OutputRenderer text={'\n\n'} variant="terminal" />);
    expect(container.querySelector('pre')?.textContent).toBe('\n\n');
  });

  it('keeps segment styling across the full terminal output', () => {
    const out = Array.from({ length: 25 }, (_, i) => `out ${i + 1}`).join('\n') + '\n';
    const err = 'stderr:\nboom\n';
    const trailer = '[exit code: 1]';
    render(
      <OutputRenderer
        text={out + err + trailer}
        variant="terminal"
        segments={[
          { text: out },
          { text: err, className: 'text-status-error' },
          { text: trailer, className: 'text-text-tertiary' },
        ]}
      />,
    );
    const pre = screen.getByText(/out 25/).closest('pre') as HTMLElement;
    const shown = (pre.textContent ?? '').split('\n');
    expect(shown[0]).toBe('out 1');
    expect(pre.textContent).toBe(out + err + trailer);
    expect(screen.getByText(/boom/)).toHaveClass('text-status-error');
    expect(screen.getByText('[exit code: 1]')).toHaveClass('text-text-tertiary');
  });

  it('does not treat text between bracketed prefixes as a tool-call error', () => {
    expect(isError('Error: [agent] unexpected [search] tool call failed: unavailable')).toBe(false);
  });

  /** The server's `completedToolExecutionStatus` counts this shape as a
   *  failure while the run step stays `completed`; the card must agree with
   *  the label the server wrote for the same call. */
  it('treats schema-validation feedback as a failed call', () => {
    expect(
      isError(
        'Error: Tool "slow_echo" input failed schema validation. Missing required fields: text.' +
          "Use this tool's declared arguments.\n Please fix your mistakes.",
      ),
    ).toBe(true);
    expect(isError('Error: something went wrong, then it recovered')).toBe(false);
  });
});
