import { Check } from 'lucide-react';
import { VisuallyHidden } from '@ariakit/react';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** The selected row's check, in the trailing slot every row shares, with its spoken state. */
export default function SelectedMark({ className }: { className?: string }) {
  const localize = useLocalize();
  return (
    <>
      <Check className={cn('text-text-primary size-4 shrink-0', className)} aria-hidden="true" />
      <VisuallyHidden>{localize('com_a11y_selected')}</VisuallyHidden>
    </>
  );
}
