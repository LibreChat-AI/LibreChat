import { render } from '@testing-library/react';
import { BookOpen, ChevronDown, ChevronRight, Search } from 'lucide-react';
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

describe('activation one-shot', () => {
  const pulse = (container: HTMLElement) =>
    container.querySelector('svg')?.getAttribute('data-sidebar-icon-pulse');
  const matchMedia = window.matchMedia;
  const prefersReduced = (reduce: boolean) => {
    window.matchMedia = ((query: string) => ({
      matches: reduce && query.includes('reduce'),
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as unknown as typeof window.matchMedia;
  };
  afterEach(() => {
    window.matchMedia = matchMedia;
  });

  it('plays only when the destination becomes current, not when it mounts current', () => {
    prefersReduced(false);
    const { container, rerender } = render(<SidebarIcon icon={BookOpen} active={true} />);
    expect(pulse(container)).toBeNull();
    rerender(<SidebarIcon icon={BookOpen} active={false} />);
    expect(pulse(container)).toBeNull();
    rerender(<SidebarIcon icon={BookOpen} active={true} />);
    expect(pulse(container)).toBe('active');
  });

  it('stays still with reduced motion', () => {
    prefersReduced(true);
    const { container, rerender } = render(<SidebarIcon icon={BookOpen} active={false} />);
    rerender(<SidebarIcon icon={BookOpen} active={true} />);
    expect(pulse(container)).toBeNull();
  });
});
