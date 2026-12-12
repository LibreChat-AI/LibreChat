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
      variant="chip-toggle"
      aria-label={label}
      aria-pressed={checked}
      className="shrink-0"
      onClick={() => onCheckedChange(!checked)}
    >
      {label}
    </Button>
  );
}

export default OfficialAgentsFilter;
