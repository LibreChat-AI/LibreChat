import { useId } from 'react';
import { useAtom } from 'jotai';
import { Label, Switch, InfoHoverCard, ESide } from '@librechat/client';
import { sidebarLabelsAtom, resolveSidebarLabels } from '~/store/sidebarLabels';
import { useGetStartupConfig } from '~/data-provider';
import { useLocalize } from '~/hooks';

export default function SidebarLabels() {
  const localize = useLocalize();
  const [preference, setPreference] = useAtom(sidebarLabelsAtom);
  const { data: config } = useGetStartupConfig();
  const configured = config?.interface?.sidebarLabels;
  const enforced = typeof configured === 'boolean';
  const id = useId();

  return (
    <div className="flex w-full items-center justify-between gap-4">
      <div className="flex items-center gap-2">
        <Label variant="row" id={`${id}-label`} htmlFor={id}>
          {localize('com_nav_sidebar_labels')}
        </Label>
        {enforced && (
          <InfoHoverCard side={ESide.Bottom} text={localize('com_nav_sidebar_enforced')} />
        )}
      </div>
      <Switch
        id={id}
        checked={resolveSidebarLabels(preference, configured)}
        disabled={config == null || enforced}
        onCheckedChange={(checked) => setPreference(checked ? 'labels' : 'icons')}
        data-testid="sidebar-labels-switch"
        aria-labelledby={`${id}-label`}
      />
    </div>
  );
}
