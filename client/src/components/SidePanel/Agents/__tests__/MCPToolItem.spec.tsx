import '@testing-library/jest-dom/extend-expect';
import { fireEvent, render, screen } from '@testing-library/react';
import type { AgentToolType } from 'librechat-data-provider';
import MCPToolItem from '../MCPToolItem';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('@librechat/client', () => ({
  InfoHoverCard: () => null,
  Label: (props: React.ComponentProps<'label'>) => <label {...props} />,
  Button: ({
    children,
    variant: _variant,
    size: _size,
    ...props
  }: React.ComponentProps<'button'> & { variant?: string; size?: string }) => (
    <button {...props}>{children}</button>
  ),
  Checkbox: ({
    checked,
    onCheckedChange,
    ...props
  }: React.ComponentProps<'input'> & { onCheckedChange: () => void }) => (
    <input type="checkbox" checked={checked} onChange={onCheckedChange} {...props} />
  ),
  Switch: ({
    checked,
    onCheckedChange,
    ...props
  }: React.ComponentProps<'button'> & { checked?: boolean; onCheckedChange: () => void }) => (
    <button role="switch" aria-checked={checked} onClick={onCheckedChange} {...props} />
  ),
}));

jest.mock('~/components/ui', () => ({
  Collapse: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
    open ? children : null,
}));

const tool = {
  tool_id: 'mcp:srv:execute',
  metadata: { name: 'execute', description: 'Runs JavaScript code against the API.' },
} as unknown as AgentToolType;

const options = [
  { label: 'com_ui_mcp_defer_loading', enable: 'deferredToolsEnabled', toggle: 'onToggleDefer' },
  {
    label: 'com_ui_mcp_background',
    enable: 'backgroundToolsEnabled',
    toggle: 'onToggleBackground',
  },
  { label: 'com_ui_mcp_intent', enable: 'toolIntentsEnabled', toggle: 'onToggleIntent' },
  {
    label: 'com_ui_mcp_programmatic',
    enable: 'programmaticToolsEnabled',
    toggle: 'onToggleProgrammatic',
  },
] as const;

function setup(overrides: Partial<React.ComponentProps<typeof MCPToolItem>> = {}) {
  const props = {
    tool,
    isSelected: false,
    isDeferred: false,
    isProgrammatic: false,
    isBackground: false,
    isIntent: false,
    intentDisabled: false,
    deferredToolsEnabled: false,
    programmaticToolsEnabled: false,
    programmaticToolsAvailable: false,
    backgroundToolsEnabled: false,
    toolIntentsEnabled: false,
    onToggleSelect: jest.fn(),
    onToggleDefer: jest.fn(),
    onToggleProgrammatic: jest.fn(),
    onToggleBackground: jest.fn(),
    onToggleIntent: jest.fn(),
    ...overrides,
  };
  render(<MCPToolItem {...props} />);
  return props;
}

describe('MCPToolItem', () => {
  test('the checkbox selects the tool', () => {
    const props = setup();
    fireEvent.click(screen.getByRole('checkbox', { name: 'execute' }));
    expect(props.onToggleSelect).toHaveBeenCalledTimes(1);
  });

  test.each(options)('$label sits behind the row and its switch toggles it', (option) => {
    const props = setup({ [option.enable]: true, programmaticToolsAvailable: true });
    expect(screen.queryByRole('switch', { name: option.label })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'com_ui_tools_info: execute' }));
    expect(screen.getByText('Runs JavaScript code against the API.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('switch', { name: option.label }));
    expect(props[option.toggle]).toHaveBeenCalledTimes(1);
    expect(screen.getAllByRole('switch')).toHaveLength(1);
  });

  test('programmatic is inert until Code Interpreter is selected', () => {
    setup({ programmaticToolsEnabled: true });
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_tools_info: execute' }));
    expect(screen.getByRole('switch', { name: 'com_ui_mcp_programmatic' })).toBeDisabled();
  });

  test('an existing programmatic setting can be cleared after Code Interpreter is disabled', () => {
    setup({ programmaticToolsEnabled: true, isProgrammatic: true });
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_tools_info: execute' }));
    expect(screen.getByRole('switch', { name: 'com_ui_mcp_programmatic' })).toBeEnabled();
  });

  test('the intent label is inert for programmatic-only tools (it can never render)', () => {
    setup({ toolIntentsEnabled: true, intentDisabled: true });
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_tools_info: execute' }));
    expect(screen.getByRole('switch', { name: 'com_ui_mcp_intent' })).toBeDisabled();
  });
});
