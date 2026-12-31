import { fireEvent, render, screen } from '@testing-library/react';
import type { Endpoint } from '~/common';
import VirtualizedModelList from '../VirtualizedModelList';

jest.mock('@ariakit/react', () => ({
  useComboboxContext: () => null,
}));

jest.mock('../EndpointModelItem', () => ({
  EndpointModelItem: ({ modelId }: { modelId: string }) => (
    <div role="option" aria-selected="false">
      {modelId}
    </div>
  ),
}));

const endpoint: Endpoint = {
  value: 'openrouter',
  label: 'OpenRouter',
  hasModels: true,
  models: [],
  icon: null,
};

it('uses the menu width and windows rows against its scroll position', () => {
  jest.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(240);
  let containerWidth = 300;
  jest.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.hasAttribute('data-endpoint-models') ? containerWidth : 0;
  });

  const modelIds = Array.from({ length: 150 }, (_, index) => `model-${index}`);
  const props = {
    endpoint,
    modelIds,
    globalByName: new Map<string, boolean>(),
    isFavorite: () => false,
    onToggleFavorite: () => undefined,
    precedingOptionCount: 0,
  };
  const menu = (key: string) => (
    <div role="listbox">
      <VirtualizedModelList {...props} key={key} />
    </div>
  );
  const { container, rerender } = render(menu('all'));
  const grid = container.querySelector<HTMLElement>('[role=presentation]');

  expect(grid).toHaveStyle({ width: '300px' });
  expect(container.querySelectorAll('[role="option"]').length).toBeGreaterThan(0);
  expect(container.querySelectorAll('[role="option"]').length).toBeLessThan(modelIds.length);

  containerWidth = 420;
  const list = screen.getByRole('listbox');
  fireEvent.scroll(list, { target: { scrollTop: 150 * 36 - 240 } });
  expect(screen.getByText('model-149')).toBeVisible();
  expect(screen.queryByText('model-0')).toBeNull();

  rerender(menu('broad-search'));
  expect(container.querySelector('[role=presentation]')).toHaveStyle({ width: '420px' });
});
