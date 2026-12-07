import { forwardRef } from 'react';
import { Copy } from 'lucide';
import { MorphIcon as StateIcon } from 'morphicons/react';
import type { ForwardRefExoticComponent, RefAttributes } from 'react';
import type { MorphHandle, MorphIconProps } from 'morphicons/react';
export type { IconInput, IconNode, MorphHandle, MorphIconProps } from 'morphicons/react';

// Prop-driven state changes use the library's static endpoint mode. Hover motion is scoped separately.
export const MorphIcon: ForwardRefExoticComponent<MorphIconProps & RefAttributes<MorphHandle>> =
  forwardRef<MorphHandle, MorphIconProps>(function MorphIcon(props, ref) {
    return (
      <StateIcon
        {...props}
        ref={ref}
        from={props.icon ?? props.from}
        to={props.icon ?? props.to}
        progress={props.icon != null ? 1 : props.progress}
        data-icon-motion={props.icon === Copy ? 'copy-compound' : 'off'}
      />
    );
  });
