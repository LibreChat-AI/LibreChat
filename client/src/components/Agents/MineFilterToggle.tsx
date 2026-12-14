import { UserRound, UserRoundCheck } from 'lucide';
import { Button, MorphIcon, TooltipAnchor } from '@librechat/client';
import { useLocalize } from '~/hooks';

interface MineFilterToggleProps {
  iconOnly?: boolean;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}

const MineFilterToggle: React.FC<MineFilterToggleProps> = ({
  checked,
  onCheckedChange,
  iconOnly = false,
}) => {
  const localize = useLocalize();

  return (
    <TooltipAnchor
      description={localize('com_agents_filter_mine')}
      render={
        <Button
          variant={iconOnly ? 'quiet' : 'outline-toggle'}
          aria-label={localize('com_agents_my_agents')}
          size={iconOnly ? 'icon-sm' : 'compact'}
          aria-pressed={checked}
          className="max-w-full min-w-0"
          onClick={() => onCheckedChange(!checked)}
        >
          <MorphIcon
            icon={iconOnly && checked ? UserRoundCheck : UserRound}
            className="size-3.5 shrink-0"
          />
          {!iconOnly && <span className="truncate">{localize('com_agents_my_agents')}</span>}
        </Button>
      }
    />
  );
};

export default MineFilterToggle;
