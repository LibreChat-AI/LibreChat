import { useMemo, useCallback } from 'react';
import { EModelEndpoint, isRetiredEndpoint } from 'librechat-data-provider';
import { useUserKeyQuery, useUpdateUserKeysMutation } from 'librechat-data-provider/react-query';
import { useGetEndpointsQuery } from '~/data-provider';

const useUserKey = (endpoint: string) => {
  const { data: endpointsConfig } = useGetEndpointsQuery();
  const config = endpointsConfig?.[endpoint ?? ''];

  const { azure } = config ?? {};
  const archive = isRetiredEndpoint(endpoint);
  let keyName = endpoint;

  if (azure && !archive) {
    keyName = EModelEndpoint.azureOpenAI;
  }

  const { mutateAsync, isLoading: isSaving } = useUpdateUserKeysMutation();
  const checkUserKey = useUserKeyQuery(keyName);

  const status = checkUserKey.data;
  /** The stored key's expiry, `never` included: `null` without a key, `undefined` while loading. */
  const savedExpiry = status && (status.expiresAt || null);
  const getExpiry = useCallback(() => {
    if (!status) {
      return undefined;
    }
    // Preserve the composer’s existing fallback; archive settings distinguish an unset key.
    return status.expiresAt || (archive ? undefined : 'never');
  }, [status, archive]);

  const checkExpiry = useCallback(() => {
    const expiresAt = getExpiry();
    if (!expiresAt) {
      return true;
    }

    const expiresAtDate = new Date(expiresAt);
    if (expiresAtDate < new Date()) {
      return false;
    }
    return true;
  }, [getExpiry]);

  const saveUserKey = useCallback(
    (userKey: string, expiresAt: number | null) => {
      const dateStr = expiresAt ? new Date(expiresAt).toISOString() : '';
      return mutateAsync({
        name: keyName,
        value: userKey,
        expiresAt: dateStr,
      });
    },
    [mutateAsync, keyName],
  );

  return useMemo(
    () => ({ savedExpiry, getExpiry, checkExpiry, saveUserKey, isSaving }),
    [savedExpiry, getExpiry, checkExpiry, saveUserKey, isSaving],
  );
};

export default useUserKey;
