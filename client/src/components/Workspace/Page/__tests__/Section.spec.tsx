import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import { AddButton, RowHead } from '../Section';

describe('RowHead', () => {
  it('shows only the title and the control, with the description behind an info button', async () => {
    render(
      <RowHead label="Skills" info="Add a skill to give your agent reusable instructions.">
        <AddButton label="Add" />
      </RowHead>,
    );
    expect(screen.getByRole('heading', { name: 'Skills' })).toBeInTheDocument();
    expect(
      screen.queryByText('Add a skill to give your agent reusable instructions.'),
    ).not.toBeInTheDocument();
    const info = screen.getByRole('button', {
      name: 'Add a skill to give your agent reusable instructions.',
    });
    await userEvent.tab();
    expect(info).toHaveFocus();
    expect(
      await screen.findAllByText('Add a skill to give your agent reusable instructions.'),
    ).not.toHaveLength(0);
  });

  it('renders no info button when there is nothing to describe', () => {
    render(<RowHead label="Tools" />);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});
