import { useId, useState } from 'react';
import { Button, Label, InfoHoverCard } from '@librechat/client';
import type { ReactNode } from 'react';
import type { AgentItem } from '../Tools/items/types';
import { getIconForItem } from '../Tools/items/icons';
import { useLocalize } from '~/hooks';

/** A labelled control. Beside its label while the panel has room for both; on a narrow
 *  panel the label sits above a control that takes the whole width. */
export function Field({
  label,
  htmlFor,
  id,
  info,
  children,
}: {
  label: ReactNode;
  htmlFor?: string;
  id?: string;
  /** What the setting does, behind an Info beside the label. */
  info?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5 @xs:flex-row @xs:items-center @xs:justify-between @xs:gap-3">
      <div className="flex min-w-0 items-center gap-1.5">
        <Label id={id} htmlFor={htmlFor} variant="row" className="w-auto min-w-0">
          {label}
        </Label>
        {info != null && <InfoHoverCard text={info} />}
      </div>
      <div className="flex w-full min-w-0 items-center gap-2 @xs:w-[13.5rem] @xs:shrink-0">
        {children}
      </div>
    </div>
  );
}

/** The neutral tile an attached item shows: its own image when it has one, its icon if not. */
export function ItemIcon({ item }: { item: AgentItem }) {
  const { Icon, iconUrl } = getIconForItem(item);
  const [failed, setFailed] = useState(false);
  return (
    <Tile>
      {iconUrl != null && !failed ? (
        <img
          src={iconUrl}
          alt=""
          className="size-full object-cover"
          loading="lazy"
          onError={() => setFailed(true)}
        />
      ) : (
        <Icon className="size-4" strokeWidth={1.75} />
      )}
    </Tile>
  );
}

export function Tile({ children }: { children: ReactNode }) {
  return (
    <span
      className="border-border-light text-text-primary flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-lg border"
      aria-hidden="true"
    >
      {children}
    </span>
  );
}

/** One attached thing: a tile, its name over a line about it (and its status, so a narrow
 *  panel never cuts the name short for it), and Manage, which opens the
 *  dialog where everything about it is set, removal included. */
export function Row({
  icon,
  title,
  subtitle,
  status,
  onManage,
}: {
  icon: ReactNode;
  title: string;
  subtitle?: string;
  status?: ReactNode;
  onManage: () => void;
}) {
  const localize = useLocalize();
  const titleId = useId();
  return (
    <div className="flex min-h-11 items-center gap-3">
      {icon}
      <div className="flex min-w-0 flex-1 flex-col">
        <span id={titleId} className="text-text-primary truncate text-sm">
          {title}
        </span>
        {((subtitle != null && subtitle !== '') || status != null) && (
          <span className="flex min-w-0 items-center gap-1.5">
            {subtitle != null && subtitle !== '' && (
              <span className="text-text-secondary truncate text-xs">{subtitle}</span>
            )}
            {status}
          </span>
        )}
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="shrink-0"
        aria-describedby={titleId}
        onClick={onManage}
      >
        {localize('com_ui_manage')}
      </Button>
    </div>
  );
}

/** Says an item cannot work until it is set up, in the words the rest of the app uses. */
export function NeedsSetup() {
  const localize = useLocalize();
  return (
    <span className="bg-status-warning-subtle text-status-warning text-2xs shrink-0 rounded px-1 leading-4">
      {localize('com_ui_tools_needs_setup')}
    </span>
  );
}
