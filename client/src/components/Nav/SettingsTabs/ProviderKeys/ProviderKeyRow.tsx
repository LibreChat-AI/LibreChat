import { useState } from 'react';
import { cn, Button } from '@librechat/client';
import { getProviderName } from '@librechat/chat';
import { EModelEndpoint, getEndpointField } from 'librechat-data-provider';
import type { ArchiveFileKey, TEndpointsConfig } from 'librechat-data-provider';
import { ResolvedProviderIcon } from '~/components/Endpoints/ResolvedProviderIcon';
import { getKeyStatus } from '~/components/Input/SetKeyDialog/utils';
import { useUserKey, useLocalize, useClockFormat } from '~/hooks';
import { SetKeyDialog } from '~/components/Input/SetKeyDialog';
import { useProviderIcon } from '~/hooks/Endpoint';

interface ProviderKeyRowProps {
  endpoint: string;
  endpointsConfig?: TEndpointsConfig;
  archive?: ArchiveFileKey;
}

export default function ProviderKeyRow({
  endpoint,
  endpointsConfig,
  archive,
}: ProviderKeyRowProps) {
  const localize = useLocalize();
  const [dialogOpen, setDialogOpen] = useState(false);
  const { savedExpiry } = useUserKey(endpoint);

  const endpointType = getEndpointField(endpointsConfig, endpoint, 'type');
  const archiveProvider =
    archive?.name === 'assistants' ? EModelEndpoint.openAI : EModelEndpoint.azureOpenAI;
  const { provider, imageURL } = useProviderIcon({
    endpoint: archive ? archiveProvider : endpoint,
    endpointsConfig,
  });
  const label = archive
    ? localize(
        archive.name === 'assistants' ? 'com_ui_openai_archive_key' : 'com_ui_azure_archive_key',
      )
    : getProviderName(endpoint, localize);
  const hour12 = useClockFormat();
  const status = getKeyStatus(localize, savedExpiry, hour12);

  return (
    <>
      <div className="flex items-center justify-between gap-3 py-2">
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex shrink-0 items-center justify-center" aria-hidden="true">
            <ResolvedProviderIcon
              provider={provider}
              imageURL={imageURL}
              size={20}
              className="icon-md shrink-0"
            />
          </div>
          <div className="min-w-0">
            <div className="text-text-primary truncate font-medium">{label}</div>
            {savedExpiry !== undefined && (
              <div
                className={cn(
                  'text-xs',
                  status?.expired ? 'text-text-destructive' : 'text-text-secondary',
                )}
              >
                {status?.label ?? localize('com_ui_provider_api_keys_not_set')}
              </div>
            )}
          </div>
        </div>
        <Button variant="outline" onClick={() => setDialogOpen(true)}>
          {status && !status.expired
            ? localize('com_ui_update')
            : localize('com_endpoint_config_key')}
        </Button>
      </div>
      {dialogOpen && (
        <SetKeyDialog
          open={dialogOpen}
          onOpenChange={setDialogOpen}
          endpoint={endpoint}
          endpointType={endpointType}
          archiveLabel={archive ? label : undefined}
          userProvideURL={
            archive?.userProvideURL ?? getEndpointField(endpointsConfig, endpoint, 'userProvideURL')
          }
          userProvideAccessKeyId={getEndpointField(
            endpointsConfig,
            endpoint,
            'userProvideAccessKeyId',
          )}
          userProvideSecretAccessKey={getEndpointField(
            endpointsConfig,
            endpoint,
            'userProvideSecretAccessKey',
          )}
          userProvideSessionToken={getEndpointField(
            endpointsConfig,
            endpoint,
            'userProvideSessionToken',
          )}
          userProvideBearerToken={getEndpointField(
            endpointsConfig,
            endpoint,
            'userProvideBearerToken',
          )}
        />
      )}
    </>
  );
}
