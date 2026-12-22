import * as Ariakit from '@ariakit/react';
import { Button, cn, dropdownItemSpacing } from '@librechat/client';
import type { ReactElement, ReactNode } from 'react';
import { PlaceContext, useWithin } from './context';

export type ChatPanelLinkProps = {
  label: string;
  icon?: ReactNode;
  onSelect: () => void;
};

/**
 * One row of the host's own. It is drawn, and reached by keyboard, as the rows around it: an item of
 * the menu in `ChatPanelPicker`, a button in `ChatPanelHistory`.
 */
export function ChatPanelLink({ label, icon, onSelect }: ChatPanelLinkProps): ReactElement {
  const place = useWithin(PlaceContext, 'ChatPanelLink', 'ChatPanelPicker` or `ChatPanelHistory');
  const mark = icon != null && (
    <span className="size-theme-icon me-2 shrink-0 [&>svg]:size-full" aria-hidden="true">
      {icon}
    </span>
  );
  if (place === 'history') {
    return (
      <Button type="button" variant="ghost" onClick={onSelect}>
        {mark}
        {label}
      </Button>
    );
  }
  return (
    <Ariakit.MenuItem
      className={cn(
        'text-text-primary hover:bg-surface-hover focus:bg-surface-hover flex w-full cursor-pointer items-center rounded-lg text-start text-sm outline-hidden',
        dropdownItemSpacing,
      )}
      onClick={onSelect}
    >
      {mark}
      {label}
    </Ariakit.MenuItem>
  );
}
