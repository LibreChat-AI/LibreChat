import { forwardRef } from 'react';
import { Copy } from 'lucide';
import { MorphIcon as StateIcon } from 'morphicons/react';
import type { ForwardRefExoticComponent, RefAttributes } from 'react';
import type { MorphHandle, MorphIconProps } from 'morphicons/react';
export type { IconInput, IconNode, MorphHandle, MorphIconProps } from 'morphicons/react';

// A changed `icon` morphs into the new glyph (instantly under reduced motion). Hover motion is
// scoped separately.
export const MorphIcon: ForwardRefExoticComponent<MorphIconProps & RefAttributes<MorphHandle>> =
  forwardRef<MorphHandle, MorphIconProps>(function MorphIcon(props, ref) {
    return (
      <StateIcon
        {...props}
        ref={ref}
        data-icon-motion={props.icon === Copy ? 'copy-compound' : 'off'}
      />
    );
  });
