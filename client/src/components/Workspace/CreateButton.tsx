import { forwardRef } from 'react';
import { Plus } from 'lucide-react';
import { Button, TooltipAnchor } from '@librechat/client';
import type { ComponentPropsWithoutRef } from 'react';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import { useWorkspace } from './presentation';

type CreateButtonProps = Omit<
  ComponentPropsWithoutRef<typeof Button>,
  'variant' | 'size' | 'className' | 'children' | 'aria-label'
> & {
  /** What it creates, such as "New skill". */
  label: string;
};

/** The one button that adds something to a section: solid with its label in a page's bar, and a
 *  plus that names itself in a tooltip where there is no room, on a phone and in the side panel. */
const CreateButton = forwardRef<HTMLButtonElement, CreateButtonProps>(function CreateButton(
  { label, ...props },
  ref,
) {
  const workspace = useWorkspace();
  const phone = useDrawerViewport();
  if (workspace && !phone) {
    return (
      <Button ref={ref} type="button" {...props}>
        <Plus className="size-4" aria-hidden="true" />
        {label}
      </Button>
    );
  }
  return (
    <TooltipAnchor
      description={label}
      side="bottom"
      render={
        <Button
          ref={ref}
          type="button"
          variant={workspace ? 'default' : 'ghost'}
          size="icon"
          className={workspace ? 'shrink-0' : 'size-8 shrink-0'}
          aria-label={label}
          {...props}
        >
          <Plus className="size-4" aria-hidden="true" />
        </Button>
      }
    />
  );
});

export default CreateButton;
