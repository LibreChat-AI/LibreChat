import { render, screen } from '@testing-library/react';
import Status from '../Status';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string | number>) =>
    values ? `${key}:${Object.values(values).join(',')}` : key,
}));

describe('Status', () => {
  it('names the stored version when nothing is pending', () => {
    render(<Status state="saved" version={3} />);
    expect(screen.getByRole('status')).toHaveTextContent('com_agents_editor_saved_version:3');
  });

  it('falls back to a plain saved state without a version', () => {
    render(<Status state="saved" />);
    expect(screen.getByRole('status')).toHaveTextContent('com_agents_editor_saved');
  });

  it.each([
    ['unsaved', 'com_ui_unsaved_changes'],
    ['saving', 'com_agents_editor_saving'],
    ['failed', 'com_agents_editor_not_saved'],
    ['invalid', 'com_agents_editor_fix_fields'],
    ['view', 'com_agents_editor_view_only'],
  ] as const)('says %s in words', (state, text) => {
    render(<Status state={state} version={2} />);
    expect(screen.getByRole('status')).toHaveTextContent(text);
  });

  it('says nothing about an agent that does not exist yet', () => {
    const { container } = render(<Status state="new" />);
    expect(container).toBeEmptyDOMElement();
  });
});
