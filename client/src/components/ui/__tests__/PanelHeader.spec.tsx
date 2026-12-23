import { render, screen } from '@testing-library/react';
import {
  WorkspaceActionsContext,
  WorkspaceSearchContext,
  WorkspaceContext,
} from '~/components/Workspace/presentation';
import PanelHeader from '../PanelHeader';

const adminLabel = 'admin';
const createLabel = 'create';
const admin = <button type="button">{adminLabel}</button>;
const action = <button type="button">{createLabel}</button>;

describe('PanelHeader admin slot', () => {
  it('leaves admin out of the sidebar header, where the panel footer carries it', () => {
    render(<PanelHeader title="Prompts" action={action} admin={admin} />);
    expect(screen.queryByRole('button', { name: 'admin' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'create' })).toBeInTheDocument();
  });

  it('shows admin beside the create action in the full-page workspace', () => {
    render(
      <WorkspaceContext.Provider value={true}>
        <PanelHeader title="Prompts" action={action} admin={admin} />
      </WorkspaceContext.Provider>,
    );
    const buttons = screen.getAllByRole('button').map((button) => button.textContent);
    expect(buttons).toEqual(['admin', 'create']);
    // The page header owns the h1; the panel only names its region.
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
    expect(screen.getByText('Prompts')).toHaveClass('sr-only');
  });

  it('moves the actions into the page header slot when one is mounted', () => {
    const slot = document.createElement('div');
    document.body.appendChild(slot);
    render(
      <WorkspaceContext.Provider value={true}>
        <WorkspaceActionsContext.Provider value={slot}>
          <PanelHeader title="Prompts" action={action} admin={admin} />
        </WorkspaceActionsContext.Provider>
      </WorkspaceContext.Provider>,
    );
    expect(Array.from(slot.querySelectorAll('button'), (button) => button.textContent)).toEqual([
      'admin',
      'create',
    ]);
    slot.remove();
  });

  it('moves the search into the page header search slot when one is mounted', () => {
    const slot = document.createElement('div');
    document.body.appendChild(slot);
    render(
      <WorkspaceContext.Provider value={true}>
        <WorkspaceSearchContext.Provider value={slot}>
          <PanelHeader title="Prompts" search={<input aria-label="filter" />} />
        </WorkspaceSearchContext.Provider>
      </WorkspaceContext.Provider>,
    );
    expect(slot.querySelector('input[aria-label=filter]')).not.toBeNull();
    slot.remove();
  });
});
