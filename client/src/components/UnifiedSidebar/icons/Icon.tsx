import { Sidebar, ActionIcon } from '@librechat/client';
import { PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { ComponentType } from 'react';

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
  return (
    <ActionIcon
      icon={resolved as LucideIcon}
      className={className}
      aria-hidden="true"
      motionEnabled={enabled}
    />
  );
}
