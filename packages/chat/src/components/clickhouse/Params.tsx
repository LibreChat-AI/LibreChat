import { cn } from '@librechat/client';
import { Text } from '@clickhouse/click-ui';
import type { ReactElement } from 'react';

/** A call's arguments that have a value, each as its name and the value. */
export function Params({
  params,
  className,
}: {
  params: Record<string, string>;
  className?: string;
}): ReactElement | null {
  const entries = Object.entries(params).filter(([, value]) => value);
  if (entries.length === 0) {
    return null;
  }
  return (
    <div className={cn('flex flex-wrap gap-x-4 gap-y-1.5', className)}>
      {entries.map(([name, value]) => (
        <div key={name} className="flex items-baseline gap-1.5 text-xs">
          <Text size="xs" color="muted" weight="medium">
            {name}
          </Text>
          <span className="ch-muted rounded px-1.5 py-0.5 font-mono text-xs">{value}</span>
        </div>
      ))}
    </div>
  );
}
