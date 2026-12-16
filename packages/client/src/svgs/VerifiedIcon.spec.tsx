import { render } from '@testing-library/react';
import VerifiedIcon from './VerifiedIcon';

describe('VerifiedIcon', () => {
  it('paints the badge with a status-colored check by default', () => {
    const { container } = render(<VerifiedIcon />);
    const svg = container.querySelector('svg');
    const paths = svg?.querySelectorAll('path');
    expect(paths).toHaveLength(2);
    expect(paths?.[0]?.getAttribute('fill')).toBe('currentColor');
    expect(paths?.[0]?.hasAttribute('fill-rule')).toBe(false);
    expect(paths?.[1]?.getAttribute('class')).toBe('stroke-text-on-status');
  });

  it('cuts out the check with an evenodd compound path in monochrome mode', () => {
    const { container } = render(<VerifiedIcon monochrome />);
    const svg = container.querySelector('svg');
    const paths = svg?.querySelectorAll('path');
    expect(svg?.hasAttribute('monochrome')).toBe(false);
    expect(paths).toHaveLength(1);
    expect(paths?.[0]?.getAttribute('fill')).toBe('currentColor');
    expect(paths?.[0]?.getAttribute('fill-rule')).toBe('evenodd');
  });
});
