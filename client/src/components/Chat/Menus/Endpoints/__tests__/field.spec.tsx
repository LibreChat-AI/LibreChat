import React from 'react';
import { render, screen } from '@testing-library/react';
import { ModelSelectorContent } from '../ModelSelector';

jest.mock('@librechat/client', () => ({
  Button: jest.requireActual('@librechat/client').Button,
  TooltipAnchor: ({ description, render: child }: { description: string; render: JSX.Element }) => (
    <span data-testid="tooltip" data-description={description}>
      {child}
    </span>
  ),
}));

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('~/hooks/useCatalogWarmup', () => ({ activateCatalog: jest.fn() }));
jest.mock('~/hooks/useKeyboardShortcuts', () => ({
  useShortcutHint: (_: string, label: string) => `${label} (Ctrl+M)`,
  useShortcutAriaKey: () => 'Control+M',
}));

jest.mock('../ModelSelectorContext', () => ({
  ModelSelectorProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useModelSelectorContext: () => ({
    selectedValues: { endpoint: 'deepseek', model: 'deepseek-chat', modelSpec: '' },
    mappedEndpoints: [],
    modelSpecs: [],
    setSearchValue: jest.fn(),
    setSelectedValues: jest.fn(),
    onOpenChange: jest.fn(),
  }),
}));
jest.mock('../ModelSelectorChatContext', () => ({
  ModelSelectorChatProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
jest.mock('../utils', () => ({
  getSelectedIcon: () => null,
  getDisplayValue: () => 'deepseek-chat',
}));
jest.mock('../components', () => ({
  renderModelSpecs: () => null,
  renderEndpoints: () => null,
  renderSearchResults: () => null,
  renderCustomGroups: () => null,
}));
jest.mock('../DialogManager', () => ({ __esModule: true, default: () => null }));
jest.mock('../CustomMenu', () => ({
  CustomMenu: ({
    trigger,
    popoverClassName,
  }: {
    trigger: React.ReactNode;
    popoverClassName?: string;
  }) => (
    <div data-testid="menu" data-popover={popoverClassName ?? ''}>
      {trigger}
    </div>
  ),
}));

describe('model selector trigger', () => {
  /** A form field already has its label beside it, so the hint would only repeat it. */
  it('shows no tooltip as a form field and is named by its label and its value', () => {
    render(
      <>
        <label id="model-label" htmlFor="provider">
          {'Model'}
        </label>
        <ModelSelectorContent field={{ id: 'provider', labelledBy: 'model-label' }} />
      </>,
    );

    expect(screen.queryByTestId('tooltip')).toBeNull();
    const trigger = screen.getByRole('button', { name: 'Model deepseek-chat' });
    expect(trigger).toHaveAttribute('id', 'provider');
    expect(trigger).not.toHaveAttribute('aria-label');
    expect(trigger).not.toHaveAttribute('title');
  });

  it('keeps a name of its own as a form field without a label', () => {
    render(<ModelSelectorContent field={{ id: 'provider' }} />);

    expect(screen.queryByTestId('tooltip')).toBeNull();
    expect(
      screen.getByRole('button', { name: 'deepseek-chat, com_ui_select_model' }),
    ).toBeInTheDocument();
  });

  /** The name starts with the visible text, so the button answers to it by voice. */
  it('keeps its tooltip and shortcut in the chat header, and says which model is active', () => {
    render(<ModelSelectorContent />);

    expect(screen.getByTestId('tooltip')).toHaveAttribute(
      'data-description',
      'com_ui_select_model (Ctrl+M)',
    );
    const trigger = screen.getByTestId('model-selector-button');
    expect(trigger).toHaveAccessibleName('deepseek-chat, com_ui_select_model');
    expect(trigger).toHaveAttribute('aria-keyshortcuts', 'Control+M');
    expect(trigger).not.toHaveAttribute('aria-labelledby');
  });

  /** The page's menus take a stronger edge; nothing reaches the chat's or the panel's. */
  it('passes a popover class through only when the host gives one', () => {
    const { rerender } = render(
      <ModelSelectorContent field={{ id: 'provider', popoverClassName: 'border-border-medium' }} />,
    );
    expect(screen.getByTestId('menu')).toHaveAttribute('data-popover', 'border-border-medium');

    rerender(<ModelSelectorContent field={{ id: 'provider' }} />);
    expect(screen.getByTestId('menu')).toHaveAttribute('data-popover', '');

    rerender(<ModelSelectorContent />);
    expect(screen.getByTestId('menu')).toHaveAttribute('data-popover', '');
  });
});
