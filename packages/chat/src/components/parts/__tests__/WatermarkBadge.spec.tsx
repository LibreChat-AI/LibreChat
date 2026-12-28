/**
 * @jest-environment jsdom
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import { resolveWatermarkMetrics } from '../watermark';
import WatermarkBadge from '../WatermarkBadge';

jest.mock('@librechat/client', () => ({
  cn: (...classes: (string | boolean | undefined | null)[]) =>
    classes
      .flat(Infinity)
      .filter((c): c is string => typeof c === 'string' && c.length > 0)
      .join(' '),
}));

describe('WatermarkBadge', () => {
  it('keeps mixed-case label text on the overlay pill', () => {
    render(<WatermarkBadge label="AI-generated" />);
    const badge = screen.getByTestId('watermark-badge');
    expect(badge).not.toHaveClass('uppercase');
    expect(screen.getByText('AI-generated')).toBeInTheDocument();
  });

  it('keeps the label text on the small overlay pill', () => {
    render(<WatermarkBadge label="AI-generated" size="small" />);
    expect(screen.getByText('AI-generated')).toBeInTheDocument();
  });

  it('sizes the overlay from the same ratios as the composited pill', () => {
    const large = resolveWatermarkMetrics(768, 512, 'large');
    expect(large.fontSize).toBe(Math.max(10, Math.min(40, Math.round(768 * 0.024))));
    expect(large.margin).toBe(Math.max(2, Math.min(32, Math.round(512 * 0.025))));

    const small = resolveWatermarkMetrics(768, 512, 'small');
    expect(small.fontSize).toBe(Math.max(10, Math.min(40, Math.round(768 * 0.024 * 0.75))));
  });
});
