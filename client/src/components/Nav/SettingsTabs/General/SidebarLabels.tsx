import { useId } from 'react';
import { useAtom } from 'jotai';
import { Switch } from '@librechat/client';
import { sidebarLabelsAtom, resolveSidebarLabels } from '~/store/sidebarLabels';
import { useGetStartupConfig } from '~/data-provider';
import Row from '~/components/Nav/Settings/Row';
import { useLocalize } from '~/hooks';

export default function SidebarLabels() {
  const localize = useLocalize();
  const [preference, setPreference] = useAtom(sidebarLabelsAtom);
  const { data: config } = useGetStartupConfig();
  const configured = config?.interface?.sidebarLabels;
  const enforced = typeof configured === 'boolean';
  const id = useId();

  return (
    <Row
      id={`${id}-label`}
      htmlFor={id}
      label={localize('com_nav_sidebar_labels')}
      info={enforced ? localize('com_nav_sidebar_enforced') : undefined}
    >
      <Switch
        id={id}
        checked={resolveSidebarLabels(preference, configured)}
        disabled={config == null || enforced}
        onCheckedChange={(checked) => setPreference(checked ? 'labels' : 'icons')}
        data-testid="sidebar-labels-switch"
        aria-labelledby={`${id}-label`}
      />
    </Row>
  );
}
