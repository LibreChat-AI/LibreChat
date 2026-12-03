import { useId } from 'react';
import { useAtom } from 'jotai';
import { Label, Switch } from '@librechat/client';
import { sidebarPresentationAtom, resolveSidebarPresentation } from '~/store/sidebarPresentation';
import { useGetStartupConfig } from '~/data-provider';
import { useLocalize } from '~/hooks';

export default function SidebarContent() {
  const id = useId();
  const localize = useLocalize();
  const [preference, setPreference] = useAtom(sidebarPresentationAtom);
  const { data: config } = useGetStartupConfig();
  const configured = config?.interface?.sidebarPresentation;
  return (
    <div className="flex w-full items-center justify-between gap-4">
      <Label id={`${id}-label`} htmlFor={id}>
        {localize('com_nav_sidebar_content')}
      </Label>
      <Switch
        id={id}
        aria-labelledby={`${id}-label`}
        checked={resolveSidebarPresentation(preference, configured) === 'workspace'}
        disabled={config == null || configured != null}
        onCheckedChange={(checked) => setPreference(checked ? 'workspace' : 'panel')}
      />
    </div>
  );
}
