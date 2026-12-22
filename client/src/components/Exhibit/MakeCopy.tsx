import { CopyPlus } from 'lucide-react';
import { cn, Button, Spinner, TooltipAnchor } from '@librechat/client';
import type { TArtifact } from 'librechat-data-provider';
import useLocalize from '~/hooks/useLocalize';
import useMakeCopy from './useMakeCopy';

/** In the panel beside a chat. The page has it in its menu. */
export default function MakeCopy({
  artifact,
  version,
  className,
}: {
  artifact: TArtifact;
  version: number;
  className?: string;
}) {
  const localize = useLocalize();
  const { make, canCopy, isCopying } = useMakeCopy(artifact, version);
  if (!canCopy) {
    return null;
  }
  const label = localize('com_ui_exhibit_copy');
  const Icon = isCopying ? Spinner : CopyPlus;
  return (
    <TooltipAnchor
      side="bottom"
      description={label}
      render={
        <Button
          size="icon"
          type="button"
          variant="ghost"
          className={cn('size-9', className)}
          aria-label={label}
          aria-busy={isCopying}
          disabled={isCopying}
          onClick={() => void make()}
        >
          <Icon className="size-4" aria-hidden="true" />
        </Button>
      }
    />
  );
}
