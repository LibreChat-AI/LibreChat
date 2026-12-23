import { Sidebar } from '@librechat/client';
import { PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import type { ComponentType, SVGProps } from 'react';
import type { LucideIcon } from 'lucide-react';

type MotionIcon = ComponentType<
  SVGProps<SVGSVGElement> & {
    'data-icon-motion'?: string;
  }
>;

interface SidebarIconProps {
  icon: LucideIcon | ComponentType<{ className?: string }>;
  className?: string;
  animation?: 'panel-left-close' | 'panel-left-open';
  enabled?: boolean;
}

export default function SidebarIcon({
  icon,
  className,
  animation,
  enabled = true,
}: SidebarIconProps) {
  let resolved = icon;
  if (animation === 'panel-left-open') {
    resolved = PanelLeftOpen;
  } else if (animation === 'panel-left-close' || icon === Sidebar) {
    resolved = PanelLeftClose;
  }
  const Icon = resolved as MotionIcon;
  return (
    <Icon className={className} aria-hidden="true" data-icon-motion={enabled ? undefined : 'off'} />
  );
}
