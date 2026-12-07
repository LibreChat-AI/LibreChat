/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { PlaygroundEditingContext } from '../../../react/messages/host';
import { initEnglish } from '../../../__fixtures__/i18n';
import SiblingSwitch from '../SiblingSwitch';

beforeAll(initEnglish);

describe('SiblingSwitch', () => {
  it('renders nothing when sibling props are absent or only one branch exists', () => {
    const { container, rerender } = render(<SiblingSwitch />);
    expect(container.firstChild).toBeNull();

    rerender(<SiblingSwitch siblingIdx={0} siblingCount={1} setSiblingIdx={jest.fn()} />);
    expect(container.firstChild).toBeNull();
  });

  it('reserves the widest digit count in an aria-hidden grid sizer without polluting status text', () => {
    const { container, rerender } = render(
      <SiblingSwitch siblingIdx={10} siblingCount={11} setSiblingIdx={jest.fn()} />,
    );

    const status = screen.getByRole('status');
    const sizer = container.querySelector('[aria-hidden="true"].invisible');
    expect(status).toHaveTextContent('11 / 11');
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(status).toHaveAttribute('aria-atomic', 'true');
    expect(sizer).toHaveTextContent('00 / 11');
    expect(sizer).toHaveClass('invisible', 'pointer-events-none', 'select-none', '[grid-area:1/1]');
    expect(status).toHaveClass('[grid-area:1/1]');
    expect(status.parentElement).toHaveClass('inline-grid', 'tabular-nums', 'whitespace-nowrap');

    rerender(<SiblingSwitch siblingIdx={8} siblingCount={11} setSiblingIdx={jest.fn()} />);
    expect(screen.getByRole('status')).toHaveTextContent('9 / 11');
    expect(container.querySelector('[aria-hidden="true"].invisible')).toHaveTextContent('00 / 11');

    rerender(<SiblingSwitch siblingIdx={0} siblingCount={100} setSiblingIdx={jest.fn()} />);
    expect(screen.getByRole('status')).toHaveTextContent('1 / 100');
    expect(container.querySelector('[aria-hidden="true"].invisible')).toHaveTextContent(
      '000 / 100',
    );
  });

  it('steps between branches and respects boundary and playground editing locks', () => {
    const setSiblingIdx = jest.fn();
    const { rerender } = render(
      <SiblingSwitch siblingIdx={0} siblingCount={11} setSiblingIdx={setSiblingIdx} />,
    );

    const prev = screen.getByRole('button', { name: 'Previous sibling message' });
    const next = screen.getByRole('button', { name: 'Next sibling message' });
    expect(prev).toBeDisabled();
    expect(next).toBeEnabled();

    fireEvent.click(next);
    expect(setSiblingIdx).toHaveBeenCalledWith(1);

    rerender(<SiblingSwitch siblingIdx={10} siblingCount={11} setSiblingIdx={setSiblingIdx} />);
    expect(prev).toBeEnabled();
    expect(next).toBeDisabled();

    fireEvent.click(prev);
    expect(setSiblingIdx).toHaveBeenCalledWith(9);

    rerender(
      <PlaygroundEditingContext.Provider value={true}>
        <SiblingSwitch siblingIdx={5} siblingCount={11} setSiblingIdx={setSiblingIdx} />
      </PlaygroundEditingContext.Provider>,
    );
    expect(screen.getByRole('button', { name: 'Previous sibling message' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Next sibling message' })).toBeDisabled();
  });
});
