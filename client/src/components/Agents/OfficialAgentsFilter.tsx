import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';

interface OfficialAgentsFilterProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}

/** Styled as a sibling of the category pills so the filter row reads as one set. */
function OfficialAgentsFilter({ checked, onCheckedChange }: OfficialAgentsFilterProps) {
  const localize = useLocalize();
  const label = localize('com_agents_filter_official_agents');

  return (
    <Button
      variant="marketplace-chip"
      aria-label={label}
      aria-pressed={checked}
      className="max-w-[min(16rem,100%)] shrink-0"
      onClick={() => onCheckedChange(!checked)}
    >
      <span dir="auto" className="min-w-0 truncate">
        {label}
      </span>
    </Button>
  );
}

export default OfficialAgentsFilter;
