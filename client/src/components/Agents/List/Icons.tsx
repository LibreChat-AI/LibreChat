import { memo } from 'react';
import { TooltipAnchor } from '@librechat/client';
import type { MouseEvent } from 'react';
import type { Ability } from './abilities';
import { ABILITIES } from './abilities';
import { useLocalize } from '~/hooks';

// Four slots fit in the capabilities column. Reserve the last for overflow.
const SLOTS = 4;

const Icons = memo(function Icons({
  abilities,
  onClick,
}: {
  abilities: Ability[];
  onClick: (event: MouseEvent<HTMLElement>) => void;
}) {
  const localize = useLocalize();
  const visible = abilities.length > SLOTS ? SLOTS - 1 : SLOTS;
  const rest = abilities.slice(visible);
  const names = rest.map((id) => localize(ABILITIES[id].name)).join(', ');
  return (
    <span className="relative z-10 flex w-fit items-center gap-2 whitespace-nowrap">
      {abilities.slice(0, visible).map((id) => {
        const { icon: Icon, name, info } = ABILITIES[id];
        return (
          <TooltipAnchor
            key={id}
            focusable={false}
            aria-hidden="true"
            onClick={onClick}
            description={`${localize(name)}: ${localize(info)}`}
            render={
              <span className="text-text-secondary flex">
                <Icon className="size-4" />
              </span>
            }
          />
        );
      })}
      {rest.length > 0 && (
        <TooltipAnchor
          tabIndex={0}
          role="img"
          aria-label={names}
          onClick={onClick}
          description={names}
          render={
            <span dir="ltr" className="text-text-secondary text-sm">
              +{rest.length}
            </span>
          }
        />
      )}
    </span>
  );
});

export default Icons;
