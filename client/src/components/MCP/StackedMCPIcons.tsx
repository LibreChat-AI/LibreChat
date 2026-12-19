import { useMemo } from 'react';
import { CustomIcon, SectionIcons } from '@librechat/client';
import type { MCPServerDefinition } from '~/hooks/MCP/useMCPServerManager';
import { getSelectedServerIcons } from './mcpServerUtils';
import { cn } from '~/utils';

interface StackedMCPIconsProps {
  selectedServers: MCPServerDefinition[];
  maxIcons?: number;
  iconSize?: 'sm' | 'md';
  variant?: 'default' | 'submenu';
}

const sizeConfig = {
  sm: {
    icon: 'h-[1.125rem] w-[1.125rem]',
    container: 'h-[1.375rem] w-[1.375rem]',
    overlap: '-ms-2.5',
  },
  md: {
    icon: 'h-5 w-5',
    container: 'h-6 w-6',
    overlap: '-ms-3',
  },
};

const variantConfig = {
  default: {
    border: 'border-border-medium',
    bg: 'bg-surface-secondary',
  },
  submenu: {
    border: 'border-surface-primary',
    bg: 'bg-surface-primary',
  },
};

export default function StackedMCPIcons({
  selectedServers,
  maxIcons = 3,
  iconSize = 'md',
  variant = 'default',
}: StackedMCPIconsProps) {
  const { icons, overflowCount } = useMemo(
    () => getSelectedServerIcons(selectedServers, maxIcons),
    [selectedServers, maxIcons],
  );

  if (icons.length === 0) {
    return <SectionIcons.mcp aria-hidden="true" className="text-text-primary h-5 w-5 shrink-0" />;
  }

  const sizes = sizeConfig[iconSize];
  const colors = variantConfig[variant];

  return (
    <div className="flex items-center" aria-hidden="true">
      {icons.map((icon, index) => (
        <div
          key={icon.key}
          title={icon.displayName}
          className={cn(
            'text-text-primary relative flex items-center justify-center rounded-full border',
            colors.border,
            colors.bg,
            sizes.container,
            index > 0 && sizes.overlap,
          )}
          style={{ zIndex: icons.length - index }}
        >
          {icon.iconPath ? (
            <CustomIcon
              src={icon.iconPath}
              alt={icon.displayName}
              className={cn('rounded-full object-cover', sizes.icon)}
            />
          ) : (
            <SectionIcons.mcp
              className={iconSize === 'sm' ? 'h-[1.125rem] w-[1.125rem]' : 'h-5 w-5'}
            />
          )}
        </div>
      ))}
      {overflowCount > 0 && (
        <div
          className={cn(
            'border-surface-primary bg-surface-tertiary text-text-secondary relative flex items-center justify-center rounded-full border text-xs font-medium',
            sizes.container,
            sizes.overlap,
          )}
          style={{ zIndex: 0 }}
        >
          +{overflowCount}
        </div>
      )}
    </div>
  );
}
