import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Endpoint } from '~/common';
import VirtualizedModelList from '../VirtualizedModelList';

let mockActiveId: string | null = null;
const mockStore = {
  getState: () => ({ activeId: mockActiveId }),
  move: (id: string) => {
    mockActiveId = id;
  },
};
jest.mock('@ariakit/react', () => ({
  useComboboxContext: () => mockStore,
}));

jest.mock('../EndpointModelItem', () => ({
  EndpointModelItem: ({ modelId, posInSet }: { modelId: string; posInSet: number }) => (
    <div id={`item-${posInSet}`} role="option" aria-selected={false} aria-posinset={posInSet}>
      {modelId}
    </div>
  ),
}));

const endpoint: Endpoint = {
  value: 'agents',
  label: 'My Agents',
  hasModels: true,
  models: [],
  icon: null,
};

it('uses logical positions when two virtualized groups share a listbox', async () => {
  const modelIds = Array.from({ length: 101 }, (_, index) => `agent-${index}`);
  jest.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(240);
  jest.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(300);
  jest.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.dataset.endpointModels === 'agents-b' ? 104 * 36 : 2 * 36;
  });
  render(
    <div>
      <input />
      <div role="listbox">
        <div
          id="before"
          role="option"
          aria-selected={false}
          aria-posinset={2}
          data-testid="before"
        />
        <VirtualizedModelList
          endpoint={endpoint}
          modelIds={modelIds}
          globalByName={new Map()}
          isFavorite={() => false}
          onToggleFavorite={() => undefined}
          precedingOptionCount={2}
        />
        <div
          id="after-first"
          role="option"
          aria-selected={false}
          aria-posinset={104}
          data-testid="after-first"
        />
        <VirtualizedModelList
          endpoint={{ ...endpoint, value: 'agents-b' }}
          modelIds={modelIds}
          globalByName={new Map()}
          isFavorite={() => false}
          onToggleFavorite={() => undefined}
          precedingOptionCount={104}
        />
      </div>
    </div>,
  );

  const list = screen.getByRole('listbox');
  const input = screen.getByRole('textbox');
  fireEvent.scroll(list, { target: { scrollTop: 1800 } });
  mockActiveId = 'item-3';
  expect(fireEvent.keyDown(input, { key: 'ArrowDown' })).toBe(true);
  expect(list.scrollTop).toBe(1800);

  mockActiveId = 'before';
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  fireEvent.scroll(list);
  await waitFor(() => expect(mockActiveId).toBe('item-3'));

  mockActiveId = 'after-first';
  fireEvent.keyDown(input, { key: 'ArrowUp' });
  fireEvent.scroll(list);
  await waitFor(() => expect(mockActiveId).toBe('item-103'));
});
