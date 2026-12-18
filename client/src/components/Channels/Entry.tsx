import { Button, SlackIcon } from '@librechat/client';
import type { MouseEvent } from 'react';
import type { Tone } from './discord/Icon';
import { useLocalize } from '~/hooks';
import { Dot } from './discord/Icon';

/** A Slack app or workspace in the flat list the Discord bots use: dot, name, then Manage. */
export default function Entry({
  name,
  status,
  label,
  disabled,
  onManage,
}: {
  name: string;
  status: { tone: Tone; label: string };
  /** The Manage button's accessible name; without `onManage` the row has no button. */
  label: string;
  disabled?: boolean;
  onManage?: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const localize = useLocalize();
  return (
    <li aria-label={name} className="flex items-center gap-3">
      <span className="relative shrink-0">
        <span
          aria-hidden="true"
          className="border-border-light bg-surface-secondary text-text-primary flex size-8 items-center justify-center rounded-lg border [&_svg]:size-4"
        >
          <SlackIcon />
        </span>
        <Dot {...status} className="absolute -end-0.5 -bottom-0.5" />
      </span>
      <p className="text-text-primary min-w-0 flex-1 text-sm font-medium [overflow-wrap:anywhere]">
        {name}
      </p>
      {onManage && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="shrink-0"
          disabled={disabled}
          aria-label={label}
          onClick={onManage}
        >
          {localize('com_ui_manage')}
        </Button>
      )}
    </li>
  );
}
