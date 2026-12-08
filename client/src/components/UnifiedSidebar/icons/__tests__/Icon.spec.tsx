import { render } from '@testing-library/react';
import { ChevronDown, ChevronRight, Search } from 'lucide-react';
import SidebarIcon from '../Icon';

it.each([ChevronDown, ChevronRight, Search])(
  'renders the canonical glyph without a layout wrapper',
  (icon) => {
    const { container } = render(<SidebarIcon icon={icon} className="size-4" />);
    expect(container.firstElementChild?.tagName.toLowerCase()).toBe('svg');
    expect(container.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    expect(container.querySelector('svg')).toHaveClass('size-4');
  },
);
it('opts inactive layered icons out of interaction motion', () => {
  const { container } = render(<SidebarIcon icon={Search} enabled={false} />);
  expect(container.querySelector('svg')).toHaveAttribute('data-icon-motion', 'off');
});
