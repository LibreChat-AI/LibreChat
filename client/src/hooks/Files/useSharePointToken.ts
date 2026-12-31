import { useCallback } from 'react';
import type { GraphTokenResponse } from 'librechat-data-provider';
import { useGraphTokenQuery, useGetStartupConfig } from '~/data-provider';
import { useAuthContext } from '~/hooks/AuthContext';
import { getResponseStatus } from '~/utils/errors';

interface UseSharePointTokenProps {
  enabled?: boolean;
}

export interface SharePointTokenResult {
  token?: GraphTokenResponse;
  status?: number;
}

interface UseSharePointTokenReturn {
  isLoading: boolean;
  error: any;
  getToken: () => Promise<SharePointTokenResult>;
}

export default function useSharePointToken({
  enabled = true,
}: UseSharePointTokenProps): UseSharePointTokenReturn {
  const { user } = useAuthContext();
  const { data: startupConfig } = useGetStartupConfig();

  const sharePointBaseUrl = startupConfig?.sharePointBaseUrl;
  const sharePointPickerSharePointScope = startupConfig?.sharePointPickerSharePointScope;

  const isEntraIdUser = user?.provider === 'openid';
  const { isLoading, error, refetch } = useGraphTokenQuery({
    scopes: sharePointPickerSharePointScope,
    enabled:
      enabled &&
      isEntraIdUser &&
      startupConfig?.sharePointFilePickerEnabled === true &&
      !!sharePointBaseUrl &&
      !!sharePointPickerSharePointScope,
  });

  /**
   * The token is requested when it is about to be used and never read back from the query's cache:
   * it dies an hour after the server issues it, long before a page that stays open is reloaded.
   * The server keeps its own exchange until it is close to expiring, so the call is cheap.
   * A failed request resolves without a token and carries only the HTTP status, never the cached token.
   */
  const getToken = useCallback(async (): Promise<SharePointTokenResult> => {
    try {
      const { data } = await refetch({ throwOnError: true, cancelRefetch: false });
      return data?.access_token ? { token: data } : {};
    } catch (err) {
      return { status: getResponseStatus(err) };
    }
  }, [refetch]);

  return {
    isLoading,
    error,
    getToken,
  };
}
