import { useCallback } from 'react';
import { useRecoilValue } from 'recoil';
import { resolveSender } from '@librechat/chat';
import type { TEndpointOption } from 'librechat-data-provider';
import { useGetEndpointsQuery, useGetStartupConfig } from '~/data-provider';
import { resolveClientLang } from '~/hooks/useLocalizedConfig';
import store from '~/store';

/**
 * The response sender label for an endpoint option, from the loaded endpoints and model specs;
 * see `resolveSender` for the resolution order and the agent exemption.
 * Pass `{ localized: true }` for display-only surfaces (such as the composer placeholder) so
 * localized model spec labels follow the user's UI language; leave it false when matching the
 * server's persisted `message.sender`.
 */
export default function useGetSender({ localized = false }: { localized?: boolean } = {}) {
  const { data: startupConfig } = useGetStartupConfig();
  const { data: endpointsConfig } = useGetEndpointsQuery();
  const rawLang = useRecoilValue(store.lang);
  const lang = localized ? resolveClientLang(rawLang) : undefined;
  return useCallback(
    (endpointOption: TEndpointOption) =>
      resolveSender(endpointOption, endpointsConfig, startupConfig?.modelSpecs?.list, lang),
    [endpointsConfig, startupConfig, lang],
  );
}
