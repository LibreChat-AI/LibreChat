import { forwardRef } from 'react';
import { Button } from '@librechat/client';
import type { ComponentProps } from 'react';

/** The add button under a list: at the right end, where the rows above keep their buttons. The
 *  negative margin takes back the ghost's padding, so the label ends on the same line as theirs. */
const AddButton = forwardRef<HTMLButtonElement, ComponentProps<typeof Button>>((props, ref) => (
  <Button
    ref={ref}
    type="button"
    variant="ghost"
    size="compact"
    className="-me-2.5 self-end"
    {...props}
  />
));
AddButton.displayName = 'AddButton';

export default AddButton;
