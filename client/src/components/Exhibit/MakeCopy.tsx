import { CopyPlus } from 'lucide-react';
import { Button, Spinner, TooltipAnchor } from '@librechat/client';
import type { TArtifact } from 'librechat-data-provider';
import useLocalize from '~/hooks/useLocalize';
import useMakeCopy from './useMakeCopy';

/** In the panel beside a chat, for a person who may look at an artifact but not change it. */
export default function MakeCopy({ artifact, version }: { artifact: TArtifact; version: number }) {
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
          className="size-9"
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
