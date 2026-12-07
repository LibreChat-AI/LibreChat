import { render, screen } from '@testing-library/react';
import UsageRing from '../UsageRing';

describe('UsageRing', () => {
  it('names the reading and shows the short text in the ring', () => {
    render(<UsageRing ratio={0.4} text="40%" label="Usage: 40% used" />);
    const ring = screen.getByRole('img', { name: 'Usage: 40% used' });
    expect(ring).toHaveAttribute('tabindex', '0');
    expect(ring).toHaveTextContent('40%');
    const progressCircle = ring.querySelectorAll('circle')[1];
    expect(progressCircle).toHaveClass(
      'stroke-text-primary',
      'transition-stroke-dashoffset',
      'motion-reduce:transition-none',
    );
    expect(progressCircle).not.toHaveClass('transition-all');
  });

  it('turns amber from 80% and red once full, whatever the ratio overshoots by', () => {
    const { rerender } = render(<UsageRing ratio={0.8} text="80%" label="usage" />);
    expect(screen.getByRole('img').querySelectorAll('circle')[1]).toHaveClass(
      'stroke-status-warning',
    );
    rerender(<UsageRing ratio={1.5} text="100%" label="usage" />);
    expect(screen.getByRole('img').querySelectorAll('circle')[1]).toHaveClass(
      'stroke-text-destructive',
    );
  });

  it('uses compact LTR containment for four-character labels like 100% and 99%+', () => {
    render(<UsageRing ratio={1.42} text="99%+" label="Usage: 142% used" />);
    const ring = screen.getByRole('img', { name: 'Usage: 142% used' });
    const text = ring.querySelector('span');
    expect(text).toHaveTextContent('99%+');
    expect(text).toHaveAttribute('dir', 'ltr');
    expect(text).toHaveClass('text-3xs', 'scale-80', 'tracking-tighter', 'truncate');
  });
});
