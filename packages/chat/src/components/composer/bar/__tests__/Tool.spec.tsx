/**
 * @jest-environment jsdom
 */
import React, { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import Tool from '../Tool';

function Harness() {
  const [on, setOn] = useState(false);
  return (
    <Tool
      label="Web Search"
      icon={<svg />}
      pressed={on}
      hint="Turn on Web Search"
      onClick={() => setOn((value) => !value)}
    />
  );
}

describe('composer tool chip', () => {
  it('is a named toggle whose pressed state follows each click', () => {
    render(<Harness />);
    const button = screen.getByRole('button', { name: 'Web Search' });
    expect(button).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-pressed', 'false');
  });
});
