/**
 * @jest-environment jsdom
 */
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import type { MessagePartsHost } from '../../react/host';
import { setDefaultMessagePartsHost } from '../../react/host';
import { initEnglish } from '../../__fixtures__/i18n';
import Summary from '../Summary';

beforeAll(initEnglish);

const mockMessageContext = { current: { isSubmitting: false, isLatestMessage: false } };

setDefaultMessagePartsHost({
  useMessage: () => ({ messageId: 'msg-1', ...mockMessageContext.current }),
  useFontSize: () => 'text-base',
} as MessagePartsHost);

const partialSummary = [{ type: 'text', text: 'Half a summary before the error' }] as never;

describe('Summary', () => {
  beforeEach(() => {
    mockMessageContext.current = { isSubmitting: false, isLatestMessage: false };
  });

  it('does not present a failed round as a completed summary', () => {
    /** A failed summarize round keeps the deltas that already streamed in, so
     *  the only thing separating it from a success is this flag. */
    render(<Summary content={partialSummary} summarizing={false} failed />);

    expect(screen.getByText('Summarization failed')).toBeInTheDocument();
    expect(screen.queryByText('Conversation summarized')).not.toBeInTheDocument();
  });

  it('labels a settled round with partial text as summarized when it did not fail', () => {
    render(<Summary content={partialSummary} summarizing={false} />);

    expect(screen.getByText('Conversation summarized')).toBeInTheDocument();
    expect(screen.queryByText('Summarization failed')).not.toBeInTheDocument();
  });

  it('keeps the in-flight label while the round is still streaming', () => {
    mockMessageContext.current = { isSubmitting: true, isLatestMessage: true };
    render(<Summary content={partialSummary} summarizing />);

    expect(screen.getByText('Summarizing...')).toBeInTheDocument();
  });

  it('renders nothing when a failed round produced no text at all', () => {
    const { container } = render(<Summary content={[]} summarizing={false} failed />);

    expect(container).toBeEmptyDOMElement();
  });

  it('uses compositor-only opacity transition without transition-all or margin animation, and marks collapsed content inert', () => {
    render(<Summary content={partialSummary} summarizing={false} />);

    const toggle = screen.getByRole('button', { name: 'Conversation summarized' });
    const regionId = toggle.getAttribute('aria-controls');
    expect(regionId).toBeTruthy();
    const region = document.getElementById(regionId ?? '') as HTMLElement;

    expect(region).toHaveClass('transition-opacity', 'motion-reduce:transition-none');
    expect(region).not.toHaveClass('transition-all', 'mb-4');
    expect(region).toHaveAttribute('inert', '');

    fireEvent.click(toggle);
    expect(region).not.toHaveAttribute('inert');
    expect(region).not.toHaveClass('mb-4');
    expect(region).toHaveClass('grid-rows-[1fr]', 'opacity-100');
  });
});
