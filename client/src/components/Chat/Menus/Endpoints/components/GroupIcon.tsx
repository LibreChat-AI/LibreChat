import React, { memo } from 'react';
import { AlertCircle } from 'lucide-react';
import { resolveProviderId } from 'librechat-data-provider';
import { pxToRem, ProviderIcon, CustomIcon, useImageLoad } from '@librechat/client';
import { EntityEndpointMark, isEntityEndpoint } from '~/components/Endpoints/EntityEndpointMark';
import { isImageURL } from '~/utils/icons';

interface GroupIconProps {
  iconURL: string;
  groupName: string;
}

const GroupIcon: React.FC<GroupIconProps> = ({ iconURL, groupName }) => {
  const provider = resolveProviderId(iconURL);
  const candidateSrc =
    !isEntityEndpoint(iconURL) && !provider && isImageURL(iconURL) ? iconURL : null;
  const { src, hasError, onError } = useImageLoad(candidateSrc);

  if (isEntityEndpoint(iconURL)) {
    return (
      <div
        className="relative m-0.5 shrink-0"
        style={{ width: pxToRem(20), height: pxToRem(20) }}
        title={groupName}
      >
        <EntityEndpointMark endpoint={iconURL} />
      </div>
    );
  }

  if (provider || !isImageURL(iconURL) || hasError || src == null) {
    return (
      <div className="relative m-0.5 shrink-0" style={{ width: pxToRem(20), height: pxToRem(20) }}>
        <ProviderIcon provider={provider} size={20} className="icon-md shrink-0" />
        {hasError && src != null && (
          <div
            className="bg-surface-destructive absolute inset-e-0 top-0 flex items-center justify-center rounded-full"
            style={{ width: pxToRem(14), height: pxToRem(14) }}
          >
            <AlertCircle className="text-text-on-status size-2.5" aria-hidden="true" />
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      className="icon-md text-text-primary shrink-0 overflow-hidden rounded-full"
      style={{ width: pxToRem(20), height: pxToRem(20) }}
    >
      <CustomIcon
        key={src}
        src={src}
        alt={groupName}
        className="h-full w-full object-cover"
        onError={onError}
      />
    </div>
  );
};

export default memo(GroupIcon);
