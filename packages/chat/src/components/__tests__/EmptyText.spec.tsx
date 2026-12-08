/**
 * @jest-environment jsdom
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import { initEnglish } from '../../__fixtures__/i18n';
import EmptyText from '../EmptyText';

beforeAll(initEnglish);

describe('EmptyText', () => {
  it('names the dot for assistive technology without adding a tab stop', () => {
    render(<EmptyText />);
    const dot = screen.getByRole('img', { name: 'Thinking...' });
    expect(dot).not.toHaveAttribute('tabindex');
  });

  it('keeps the dot empty and last, which its CSS requires to draw', () => {
    const { container } = render(<EmptyText />);
    const dot = container.querySelector('.result-thinking');
    expect(dot).toBeEmptyDOMElement();
    expect(dot?.nextSibling).toBeNull();
  });
});
