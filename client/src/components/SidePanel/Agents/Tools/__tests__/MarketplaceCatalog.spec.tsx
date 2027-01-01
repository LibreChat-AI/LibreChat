import '@testing-library/jest-dom/extend-expect';
import { fireEvent, render, screen } from '@testing-library/react';
import type { AgentItem } from '../items/types';
import MarketplaceCatalog from '../MarketplaceCatalog';
import { itemKey } from '../items/selectors';

jest.mock('~/data-provider', () => ({
  ...jest.requireActual('~/data-provider'),
  useGetStartupConfig: () => ({ data: undefined }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, options?: { number?: number }) =>
    options?.number ? key + options.number : key,
  useAuthContext: () => ({ user: { id: 'u1' } }),
}));

const items: AgentItem[] = [
  {
    kind: 'builtin',
    id: 'execute_code',
    name: 'Code',
    description: 'Run',
    iconKey: 'execute_code',
  },
  {
    kind: 'tool',
    id: 'dalle',
    name: 'DALL-E',
    description: 'Images',
    iconKey: 'tool',
    plugin: { pluginKey: 'dalle' } as never,
  },
];

describe('MarketplaceCatalog', () => {
  test('clicking a card calls onToggle with the item', () => {
    const onToggle = jest.fn();
    render(<MarketplaceCatalog items={items} selectedIds={new Set()} onToggle={onToggle} />);
    fireEvent.click(screen.getByRole('button', { name: /DALL-E/ }));
    expect(onToggle).toHaveBeenCalledWith(items[1]);
  });

  test('selected ids mark cards aria-pressed=true', () => {
    render(
      <MarketplaceCatalog
        items={items}
        selectedIds={new Set([itemKey(items[1])])}
        onToggle={jest.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: /DALL-E/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: /^Code/ })).toHaveAttribute('aria-pressed', 'false');
  });

  test('names known hidden tools and numbers only unknown plugins', () => {
    const saved = ['calculator', 'ask_user_question', 'removed', 'google'];
    render(
      <MarketplaceCatalog
        items={[]}
        selectedIds={new Set()}
        onToggle={jest.fn()}
        unavailable={saved}
        attached={saved}
      />,
    );
    expect(screen.getByText('com_ui_ask_user')).toBeVisible();
    expect(screen.getByText('com_ui_tools_unavailable1')).toBeVisible();
    expect(screen.getByText('com_ui_tool_name_calculator')).toBeVisible();
    expect(screen.getByText('com_ui_tool_name_google')).toBeVisible();
    expect(screen.queryByText('com_ui_tools_unavailable2')).toBeNull();
  });

  test('missing cards show the tool kind and can only be detached, with focus passed on', () => {
    const removed = jest.fn();
    render(
      <MarketplaceCatalog
        items={[]}
        selectedIds={new Set()}
        onToggle={jest.fn()}
        unavailable={['old', 'gone', 'ask_user_question']}
        attached={['old', 'ask_user_question']}
        onRemoveMissing={removed}
      />,
    );
    const first = screen.getByRole('button', {
      name: /unavailable1 .*kind_tools .*unavailable_status/,
      pressed: true,
    });
    const detached = screen.getByRole('button', { name: /unavailable2/, pressed: false });
    expect(detached).toBeDisabled();
    fireEvent.click(first);
    expect(removed).toHaveBeenCalledWith(
      'old',
      screen.getByRole('button', { name: /com_ui_ask_user/ }),
    );
  });

  test('empty catalog shows "no results" message', () => {
    render(<MarketplaceCatalog items={[]} selectedIds={new Set()} onToggle={jest.fn()} />);
    expect(screen.getByText('com_ui_tools_search_no_results')).toBeInTheDocument();
  });
});
