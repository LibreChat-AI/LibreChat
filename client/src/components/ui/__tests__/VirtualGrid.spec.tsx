import { render, screen } from '@testing-library/react';
import VirtualGrid, { GridHeading } from '../VirtualGrid';

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));

const items = (count: number) =>
  Array.from({ length: count }, (_, index) => <p key={index}>{`item ${index}`}</p>);

/** jsdom has no layout: the virtualizer falls back to its initial viewport of 900px, and
 *  every measured row is given the 80px it was estimated at. */
describe('VirtualGrid', () => {
  let height: jest.SpyInstance;

  beforeEach(() => {
    height = jest
      .spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
      .mockImplementation(function mockHeight(this: HTMLElement) {
        return this.hasAttribute('data-index') ? 80 : 0;
      });
  });

  afterEach(() => height.mockRestore());

  it('renders only a window of a long list and keeps the full size in aria-setsize', () => {
    render(
      <VirtualGrid label="things" estimateSize={80}>
        {items(500)}
      </VirtualGrid>,
    );
    const rendered = screen.getAllByRole('listitem');
    expect(rendered.length).toBeGreaterThan(0);
    expect(rendered.length).toBeLessThan(40);
    expect(screen.getByRole('list', { name: 'things' })).toBeInTheDocument();
    expect(rendered[0]).toHaveAttribute('aria-posinset', '1');
    expect(rendered[0]).toHaveAttribute('aria-setsize', '500');
    expect(screen.getByText('item 0')).toBeInTheDocument();
    expect(screen.queryByText('item 499')).not.toBeInTheDocument();
  });

  it('gives a heading its own row and numbers only the items', () => {
    render(
      <VirtualGrid label="things" tiles={false}>
        {[
          <GridHeading key="h1">
            <h2>{'Today'}</h2>
          </GridHeading>,
          <p key="a">{'first'}</p>,
          <GridHeading key="h2">
            <h2>{'Older'}</h2>
          </GridHeading>,
          <p key="b">{'second'}</p>,
        ]}
      </VirtualGrid>,
    );
    expect(screen.getAllByRole('heading')).toHaveLength(2);
    const numbered = screen
      .getAllByRole('listitem')
      .filter((el) => el.hasAttribute('aria-posinset'));
    expect(numbered.map((el) => el.getAttribute('aria-posinset'))).toEqual(['1', '2']);
    expect(numbered[0]).toHaveAttribute('aria-setsize', '2');
  });

  it('renders a short list completely', () => {
    render(<VirtualGrid label="things">{items(3)}</VirtualGrid>);
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
  });

  it('requests the next page when the end of the loaded rows is in reach', () => {
    const onLoadMore = jest.fn();
    render(
      <VirtualGrid label="things" hasMore onLoadMore={onLoadMore}>
        {items(5)}
      </VirtualGrid>,
    );
    expect(onLoadMore).toHaveBeenCalled();
  });

  it('does not request a page while loading, after a failure, or with nothing more', () => {
    const onLoadMore = jest.fn();
    const { rerender } = render(
      <VirtualGrid label="things" hasMore loading onLoadMore={onLoadMore}>
        {items(5)}
      </VirtualGrid>,
    );
    expect(screen.getByRole('status')).toBeInTheDocument();
    rerender(
      <VirtualGrid label="things" hasMore disabled onLoadMore={onLoadMore}>
        {items(5)}
      </VirtualGrid>,
    );
    rerender(
      <VirtualGrid label="things" onLoadMore={onLoadMore}>
        {items(5)}
      </VirtualGrid>,
    );
    expect(onLoadMore).not.toHaveBeenCalled();
  });

  it('does not request a page while the end of a long list is far away', () => {
    const onLoadMore = jest.fn();
    render(
      <VirtualGrid label="things" hasMore onLoadMore={onLoadMore}>
        {items(500)}
      </VirtualGrid>,
    );
    expect(onLoadMore).not.toHaveBeenCalled();
  });
});
