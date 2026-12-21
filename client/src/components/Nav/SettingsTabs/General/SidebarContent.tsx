import { useId } from 'react';
import { useAtom } from 'jotai';
import { Switch } from '@librechat/client';
import { sidebarPresentationAtom, resolveSidebarPresentation } from '~/store/sidebarPresentation';
import { useGetStartupConfig } from '~/data-provider';
import Row from '~/components/Nav/Settings/Row';
import { useLocalize } from '~/hooks';

export default function SidebarContent() {
  const id = useId();
  const localize = useLocalize();
  const [preference, setPreference] = useAtom(sidebarPresentationAtom);
  const { data: config } = useGetStartupConfig();
  const configured = config?.interface?.sidebarPresentation;
  const enforced = configured != null;
  return (
    <Row
      id={`${id}-label`}
      htmlFor={id}
      label={localize('com_nav_sidebar_content')}
      info={enforced ? localize('com_nav_sidebar_enforced') : undefined}
    >
      <Switch
        id={id}
        aria-labelledby={`${id}-label`}
        checked={resolveSidebarPresentation(preference, configured) === 'workspace'}
        disabled={config == null || enforced}
        onCheckedChange={(checked) => setPreference(checked ? 'workspace' : 'panel')}
      />
    </Row>
  );
}
