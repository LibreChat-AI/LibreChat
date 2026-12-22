import { Button } from '@librechat/client';
import { ExternalLink } from 'lucide-react';
import { useGetStartupConfig } from '~/data-provider';
import Row from '~/components/Nav/Settings/Row';
import { useLocalize } from '~/hooks';

export default function AdminPanel() {
  const localize = useLocalize();
  const { data: startupConfig } = useGetStartupConfig();
  const adminPanelURL = startupConfig?.adminPanelURL ?? '';

  if (!adminPanelURL) {
    return null;
  }

  return (
    <Row id="admin-panel-label" label={localize('com_ui_admin_panel')}>
      <Button asChild variant="outline" aria-labelledby="admin-panel-label">
        <a href={adminPanelURL} target="_blank" rel="noopener noreferrer">
          <ExternalLink className="size-4" aria-hidden="true" />
          {localize('com_ui_open')}
        </a>
      </Button>
    </Row>
  );
}
