import { useId } from 'react';
import { useAtom } from 'jotai';
import { Label, Switch, InfoHoverCard, ESide } from '@librechat/client';
import { sidebarPresentationAtom, resolveSidebarPresentation } from '~/store/sidebarPresentation';
import { useGetStartupConfig } from '~/data-provider';
import { useLocalize } from '~/hooks';

export default function SidebarContent() {
  const id = useId();
  const localize = useLocalize();
  const [preference, setPreference] = useAtom(sidebarPresentationAtom);
  const { data: config } = useGetStartupConfig();
  const configured = config?.interface?.sidebarPresentation;
  const enforced = configured != null;
  return (
    <div className="flex w-full items-center justify-between gap-4">
      <div className="flex items-center gap-2">
        <Label variant="row" id={`${id}-label`} htmlFor={id}>
          {localize('com_nav_sidebar_content')}
        </Label>
        {enforced && (
          <InfoHoverCard side={ESide.Bottom} text={localize('com_nav_sidebar_enforced')} />
        )}
      </div>
      <Switch
        id={id}
        aria-labelledby={`${id}-label`}
        checked={resolveSidebarPresentation(preference, configured) === 'workspace'}
        disabled={config == null || enforced}
        onCheckedChange={(checked) => setPreference(checked ? 'workspace' : 'panel')}
      />
    </div>
  );
}
