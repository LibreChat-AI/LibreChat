import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/extend-expect';
import KlimaLogo from '../KlimaLogo';

describe('KlimaLogo', () => {
  test('renders an accessible wordmark whose letters follow the text colour', () => {
    const { container } = render(<KlimaLogo className="h-3" />);
    const logo = screen.getByRole('img', { name: 'Klima' });
    expect(logo).toHaveClass('text-text-primary', 'h-3');
    expect(logo).toHaveAttribute('viewBox', '0 0 201 73');
    expect(container.querySelector('g')).toHaveAttribute('fill', 'currentColor');
    expect(container.querySelector('svg > path')).toHaveAttribute('fill', '#4185F4');
  });
});
