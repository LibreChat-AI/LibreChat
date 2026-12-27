import { forwardRef } from 'react';
import { Brush } from 'lucide-react';
import { Button, TooltipAnchor, useLocalize } from '@librechat/client';
import type { ForwardRefExoticComponent, ReactElement, RefAttributes } from 'react';

/** The image window is z-250, so its tooltips have to sit above it. */
export const TOOLTIP_Z_INDEX = 300;

type CornerProps = { label: string; onClick: () => void; children: ReactElement };

/** A square button in a corner of the image window. */
export function Corner({ label, onClick, children }: CornerProps): ReactElement {
  return (
    <TooltipAnchor
      zIndex={TOOLTIP_Z_INDEX}
      description={label}
      render={
        <Button
          type="button"
          variant="floating"
          size="bare"
          className="h-10 w-10 shrink-0"
          aria-label={label}
          onClick={onClick}
        >
          {children}
        </Button>
      }
    />
  );
}

export const EditButton: ForwardRefExoticComponent<
  { onClick: () => void } & RefAttributes<HTMLButtonElement>
> = forwardRef<HTMLButtonElement, { onClick: () => void }>(function EditButton({ onClick }, ref) {
  const localize = useLocalize();
  return (
    <Button ref={ref} type="button" variant="floating" size="dense" onClick={onClick}>
      <Brush className="size-5" aria-hidden="true" />
      {localize('com_ui_area_edit')}
    </Button>
  );
});
