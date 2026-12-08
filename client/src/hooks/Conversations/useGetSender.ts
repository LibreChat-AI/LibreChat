import { useCallback } from 'react';
import { resolveSender } from '@librechat/chat';
import type { TEndpointOption, LocalizedLocaleInput } from 'librechat-data-provider';
import { useGetEndpointsQuery, useGetStartupConfig } from '~/data-provider';

/**
 * The response sender label for an endpoint option, from the loaded endpoints and model specs;
 * see `resolveSender` for the resolution order and the agent exemption.
 * Pass a resolved UI `lang` for display-only surfaces (such as the composer placeholder) so
 * localized model spec labels follow the user's language; omit it when matching the server's
 * persisted `message.sender`.
 */
export default function useGetSender(lang?: LocalizedLocaleInput) {
  const { data: startupConfig } = useGetStartupConfig();
  const { data: endpointsConfig } = useGetEndpointsQuery();
  return useCallback(
    (endpointOption: TEndpointOption) =>
      resolveSender(endpointOption, endpointsConfig, startupConfig?.modelSpecs?.list, lang),
    [endpointsConfig, startupConfig, lang],
  );
}
