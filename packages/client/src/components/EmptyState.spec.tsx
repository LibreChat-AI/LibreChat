import { Brain } from 'lucide-react';
import { render, screen } from '@testing-library/react';
import EmptyState from './EmptyState';

describe('EmptyState', () => {
  it('renders a title, a description and a decorative icon', () => {
    const { container } = render(
      <EmptyState icon={Brain} title="No memories yet" description="Add one to get started" />,
    );

    expect(screen.getByText('No memories yet')).toBeInTheDocument();
    expect(screen.getByText('Add one to get started')).toBeInTheDocument();
    // The icon carries the meaning already in the text, so it must not be announced.
    expect(container.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  });
});
