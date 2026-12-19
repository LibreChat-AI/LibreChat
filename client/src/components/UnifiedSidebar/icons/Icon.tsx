import { Sidebar, useIconActivate } from '@librechat/client';
import { PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import type { ComponentType, SVGProps } from 'react';
import type { LucideIcon } from 'lucide-react';

type MotionIcon = ComponentType<
  SVGProps<SVGSVGElement> & {
    'data-icon-motion'?: string;
    'data-sidebar-icon'?: string;
    'data-sidebar-icon-pulse'?: string;
  }
>;

interface SidebarIconProps {
  icon: LucideIcon | ComponentType<{ className?: string }>;
  className?: string;
  animation?: 'panel-left-close' | 'panel-left-open';
  enabled?: boolean;
  /** Whether the icon's destination is the current one; turning true after mount plays the
   *  activation one-shot. */
  active?: boolean;
}

export default function SidebarIcon({
  icon,
  className,
  animation,
  enabled = true,
  active,
}: SidebarIconProps) {
  let resolved = icon;
  if (animation === 'panel-left-open') {
    resolved = PanelLeftOpen;
  } else if (animation === 'panel-left-close' || icon === Sidebar) {
    resolved = PanelLeftClose;
  }
  const { pulsing, onAnimationEnd } = useIconActivate({ active, enabled });
  const Icon = resolved as MotionIcon;
  return (
    <Icon
      className={className}
      aria-hidden="true"
      data-sidebar-icon={enabled ? '' : undefined}
      data-sidebar-icon-pulse={pulsing ? 'active' : undefined}
      data-icon-motion={enabled ? undefined : 'off'}
      onAnimationEnd={pulsing ? onAnimationEnd : undefined}
    />
  );
}
