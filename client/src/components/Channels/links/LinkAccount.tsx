import { useState } from 'react';
import { Plus } from 'lucide-react';
import { Button } from '@librechat/client';
import type { ChannelLinkProvider } from 'librechat-data-provider';
import { useLocalize } from '~/hooks';

export default function LinkAccount({ provider }: { provider: ChannelLinkProvider }) {
  const localize = useLocalize();
  const [expanded, setExpanded] = useState(false);
  return (
    <div>
      <Button variant="ghost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <Plus className="size-4" aria-hidden="true" />
        {localize('com_ui_channel_link_accept')}
      </Button>
      {expanded && (
        <p className="text-text-secondary px-3 text-sm">
          {localize(
            provider === 'slack'
              ? 'com_ui_channel_link_start_slack'
              : 'com_ui_channel_link_start_discord',
          )}
        </p>
      )}
    </div>
  );
}
