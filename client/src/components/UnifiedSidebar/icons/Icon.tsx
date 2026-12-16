import { Sidebar, NewChatIcon, ActionIcon } from '@librechat/client';
import { PanelLeftClose, PanelLeftOpen, SquarePen } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { ComponentType } from 'react';

const articulatedIcons = [SquarePen];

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
  let Icon = icon;
  if (animation === 'panel-left-open') {
    Icon = PanelLeftOpen;
  } else if (animation === 'panel-left-close' || icon === Sidebar) {
    Icon = PanelLeftClose;
  } else if (icon === NewChatIcon) {
    Icon = SquarePen;
  }
  const articulatedIcon = articulatedIcons.find((candidate) => candidate === Icon);
  if (articulatedIcon) {
    return (
      <ActionIcon
        icon={articulatedIcon}
        className={className}
        aria-hidden="true"
        motionEnabled={enabled}
      />
    );
  }
  return (
    <Icon className={className} aria-hidden="true" data-icon-motion={enabled ? undefined : 'off'} />
  );
}
