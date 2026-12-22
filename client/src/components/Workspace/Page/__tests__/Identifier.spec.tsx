import { act, fireEvent, render, screen } from '@testing-library/react';
import Identifier from '../Identifier';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useCopyToClipboard: () => () => true,
}));
jest.mock('~/Providers', () => ({ useLiveAnnouncer: () => ({ announcePolite: jest.fn() }) }));

const ID = '69ee1d74d04e97125d4ac158';

function size(element: HTMLElement, width: { client: number; scroll: number }) {
  Object.defineProperty(element, 'clientWidth', { value: width.client, configurable: true });
  Object.defineProperty(element, 'scrollWidth', { value: width.scroll, configurable: true });
}

function hover(element: HTMLElement, x: number) {
  fireEvent.mouseEnter(element);
  fireEvent.mouseMove(element, { screenX: x, screenY: 10 });
  return act(async () => {
    jest.advanceTimersByTime(600);
  });
}

describe('Identifier', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
  });

  it('shows the full ID in a tooltip only when the row is too narrow for it', async () => {
    render(<Identifier value={ID} label="Copy ID" />);
    const code = screen.getByText(ID);

    size(code, { client: 200, scroll: 200 });
    await hover(code, 10);
    expect(screen.queryByRole('tooltip')).toBeNull();

    fireEvent.mouseLeave(code);
    size(code, { client: 90, scroll: 200 });
    await hover(code, 25);
    expect(screen.getByRole('tooltip')).toHaveTextContent(ID);
  });
});
