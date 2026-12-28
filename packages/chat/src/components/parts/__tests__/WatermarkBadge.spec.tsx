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

  it('renders the small overlay as a round icon badge', () => {
    render(<WatermarkBadge label="{{0}} Generated" size="small" />);
    const badge = screen.getByTestId('watermark-badge');
    expect(screen.queryByText('Generated')).not.toBeInTheDocument();
    expect(badge.querySelector('svg')).toBeInTheDocument();
    expect(badge).toHaveAttribute('data-size', 'small');
    expect(badge.style.getPropertyValue('--watermark-diameter')).not.toBe('');
  });

  it('sizes the overlay from the same ratios as the composited pill', () => {
    const large = resolveWatermarkMetrics(768, 512, 'large');
    expect(large.fontSize).toBe(Math.max(10, Math.min(40, Math.round(768 * 0.024))));
    expect(large.margin).toBe(Math.max(2, Math.min(32, Math.round(512 * 0.025))));

    const small = resolveWatermarkMetrics(768, 512, 'small');
    expect(small.smallDiameter).toBe(
      Math.max(small.iconWidth, small.iconHeight) + small.badgePadX * 2,
    );
    expect(small.smallDiameter).toBe(large.smallDiameter);
  });
});
