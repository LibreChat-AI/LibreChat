import { render, screen } from '@testing-library/react';
import useAnchor from '../anchor';

function Page({ enabled = true }: { enabled?: boolean }) {
  const ref = useAnchor<HTMLDivElement>(enabled);
  return (
    <div ref={ref}>
      <div data-testid="block" />
    </div>
  );
}

/** jsdom has no layout: the block is told where it starts. */
const startingAt = (top: number) =>
  jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ top } as DOMRect);

describe('failed block placement', () => {
  beforeEach(() => {
    window.innerHeight = 1000;
  });

  afterEach(() => jest.restoreAllMocks());

  it('ends up at the same height on screen whatever stands above it', () => {
    startingAt(80);
    const short = render(<Page />);
    expect(screen.getByTestId('block').style.paddingTop).toBe('340px');
    short.unmount();

    startingAt(200);
    render(<Page />);
    expect(screen.getByTestId('block').style.paddingTop).toBe('220px');
  });

  it('leaves the block of a dialog where the dialog centres it', () => {
    startingAt(80);
    render(
      <div role="dialog">
        <Page />
      </div>,
    );
    expect(screen.getByTestId('block').style.paddingTop).toBe('');
  });
});
