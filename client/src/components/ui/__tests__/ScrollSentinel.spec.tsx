import { render, screen } from '@testing-library/react';
import { installSentinelObserver, reachListEnd } from 'test/sentinel';
import ScrollSentinel from '../ScrollSentinel';

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));

describe('ScrollSentinel', () => {
  beforeEach(() => installSentinelObserver());

  it('asks for the next page when the end of the list comes into reach', async () => {
    const onReach = jest.fn();
    render(<ScrollSentinel hasMore loading={false} onReach={onReach} />);
    await reachListEnd();
    expect(onReach).toHaveBeenCalledTimes(1);
  });

  it('asks when the end left and came back before the browser could say so', async () => {
    const onReach = jest.fn();
    render(<ScrollSentinel hasMore loading={false} onReach={onReach} />);
    await reachListEnd(false);
    expect(onReach).toHaveBeenCalledTimes(1);
  });

  it('waits while a page loads and announces it', async () => {
    const onReach = jest.fn();
    render(<ScrollSentinel hasMore loading onReach={onReach} />);
    await reachListEnd();
    expect(onReach).not.toHaveBeenCalled();
    expect(screen.getByRole('status')).toHaveTextContent('com_ui_loading');
  });

  it('stops after a failed page until the caller retries', async () => {
    const onReach = jest.fn();
    render(<ScrollSentinel hasMore loading={false} disabled onReach={onReach} />);
    await reachListEnd();
    expect(onReach).not.toHaveBeenCalled();
  });

  it('renders nothing once every page is loaded', () => {
    const { container } = render(
      <ScrollSentinel hasMore={false} loading={false} onReach={jest.fn()} />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
