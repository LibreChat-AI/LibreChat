import { SquarePen } from 'lucide-react';
import type { ComponentPropsWithoutRef, ReactElement } from 'react';
import type { LucideIcon } from 'lucide-react';

type Props = ComponentPropsWithoutRef<LucideIcon> & { icon: LucideIcon; motionEnabled?: boolean };

/** Adds moving parts where a compound Lucide path cannot articulate independently. */
export function ActionIcon({ icon: Icon, motionEnabled = true, ...props }: Props): ReactElement {
  if (Icon === SquarePen) {
    return (
      <Icon {...props} data-icon-motion={motionEnabled ? 'writing' : 'off'}>
        <path
          data-part="ink"
          d="M8 17h6"
          pathLength="1"
          strokeDasharray="1"
          strokeDashoffset="1"
          opacity="0"
        />
      </Icon>
    );
  }
  return <Icon {...props} data-icon-motion={motionEnabled ? undefined : 'off'} />;
}
