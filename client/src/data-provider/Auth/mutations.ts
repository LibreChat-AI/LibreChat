import { useSetRecoilState } from 'recoil';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  MutationKeys,
  QueryKeys,
  dataService,
  request,
  readSessionHint,
  parseSessionHint,
} from 'librechat-data-provider';
import type { UseMutationOptions, UseMutationResult } from '@tanstack/react-query';
import type * as t from 'librechat-data-provider';
import {
  clearAllConversationStorage,
  canWriteAccountStorage,
  getStorageSession,
  markLogoutPending,
  trackLogout,
} from '~/utils';
import { useClearSessionState } from '~/hooks/Auth/useClearSessionState';
import store from '~/store';

/** A page generation changes even if the same person signs in again. Another tab can
 * replace the browser session without changing this page. Logout itself removes the hint. */
function hintOwner() {
  const hint = readSessionHint(document.cookie);
  return hint && parseSessionHint(hint)?.owner;
}

/** Only the provider callback changes this marker. Silent refresh renews the hint. */
const providerSignIn = () => /(?:^|;\s*)provider_sign_in=([^;]+)/.exec(document.cookie)?.[1];

function session() {
  const generation = request.getAuthGeneration();
  const owner = hintOwner();
  const claim = getStorageSession();
  const provider = providerSignIn();
  return {
    current: () => generation === request.getAuthGeneration(),
    expired: () =>
      request.getAuthGeneration() === generation + 1 &&
      (request.getAuthSessionIdentity() == null || request.isAuthRedirectInProgress()),
    ownsStorage: () => {
      const current = hintOwner();
      return (
        canWriteAccountStorage() &&
        getStorageSession() === claim &&
        providerSignIn() === provider &&
        (!current || current === owner)
      );
    },
  };
}

export const useLogoutUserMutation = (options?: {
  onLogout?: (redirect?: string) => void;
  onSuccess: (data: t.TLogoutResponse) => void;
}) => {
  const clearSessionState = useClearSessionState();

  return useMutation([MutationKeys.logoutUser], {
    networkMode: 'always',
    mutationFn: async (redirect: string | undefined) => {
      /** Start the request with the departing bearer, then leave even if it never answers. */
      const leave = () => (options?.onLogout ? options.onLogout(redirect) : clearSessionState());
      if (!canWriteAccountStorage()) {
        /** The logout endpoint would clear the other tab's cookies. */
        leave();
        return;
      }
      const controller = new AbortController();
      const response = dataService.logout({ signal: controller.signal });
      trackLogout(controller, response);
      leave();
      const owner = session();
      const current = () => !controller.signal.aborted && owner.current() && owner.ownsStorage();
      const data = await response.catch((error) => {
        /** A concurrent OpenID refresh can renew the departing session's hint. */
        if (current()) {
          markLogoutPending();
        }
        throw error;
      });
      if (current()) {
        options?.onSuccess(data);
      }
      return data;
    },
  });
};

export const useLoginUserMutation = (
  options?: t.MutationOptions<t.TLoginResponse, t.TLoginUser, unknown, unknown>,
): UseMutationResult<t.TLoginResponse, unknown, t.TLoginUser, unknown> => {
  const clearSessionState = useClearSessionState();
  const setQueriesEnabled = useSetRecoilState<boolean>(store.queriesEnabled);
  return useMutation([MutationKeys.loginUser], {
    mutationFn: (payload: t.TLoginUser) => dataService.login(payload),
    ...(options || {}),
    onMutate: (vars) => {
      clearSessionState({ preserveAccountSettings: true });
      options?.onMutate?.(vars);
    },
    // Queries re-enabled in setUserContext (AuthContext) after setTokenHeader runs
    onSuccess: (...args) => {
      options?.onSuccess?.(...args);
    },
    onError: (...args) => {
      setQueriesEnabled(true);
      options?.onError?.(...args);
    },
  });
};

export const useRefreshTokenMutation = (
  options?: t.MutationOptions<t.TRefreshTokenResponse | undefined, undefined, unknown, unknown>,
): UseMutationResult<t.TRefreshTokenResponse | undefined, unknown, undefined, unknown> => {
  const queryClient = useQueryClient();
  return useMutation([MutationKeys.refreshToken], {
    mutationFn: () => request.refreshToken(),
    ...(options || {}),
    onMutate: (vars) => {
      queryClient.removeQueries();
      options?.onMutate?.(vars);
    },
  });
};

/* User */
export const useDeleteUserMutation = (
  options?: Pick<t.MutationOptions<unknown, t.TDeleteUserRequest | undefined>, 'onSuccess'>,
): UseMutationResult<unknown, unknown, t.TDeleteUserRequest | undefined, unknown> => {
  const clearSessionState = useClearSessionState();

  return useMutation([MutationKeys.deleteUser], {
    mutationFn: (payload?: t.TDeleteUserRequest) => dataService.deleteUser(payload),
    onMutate: session,
    onSuccess: (data, variables, owner: ReturnType<typeof session> | undefined) => {
      if (!owner?.current()) {
        /** Expiry can clear the tab before deletion finishes. Only the deleted account's
         * stored choices remain to clear, and no new logout should start. */
        if (owner?.expired() && owner.ownsStorage()) {
          clearAllConversationStorage();
        }
        return;
      }
      if (!owner.ownsStorage()) {
        /** The old tab must leave without sending a logout for the browser's new session. */
        clearSessionState({ preserveStorage: true });
        window.location.reload();
        return;
      }
      clearSessionState();
      clearAllConversationStorage();
      options?.onSuccess?.(data, variables);
    },
  });
};

export const useUpdateUserPreferencesMutation = (
  options?: UseMutationOptions<
    t.TUpdateUserPreferencesResponse,
    Error,
    t.TUpdateUserPreferencesRequest
  >,
): UseMutationResult<
  t.TUpdateUserPreferencesResponse,
  Error,
  t.TUpdateUserPreferencesRequest,
  unknown
> => {
  const queryClient = useQueryClient();
  return useMutation<t.TUpdateUserPreferencesResponse, Error, t.TUpdateUserPreferencesRequest>(
    [MutationKeys.updateUserPreferences],
    (preferences: t.TUpdateUserPreferencesRequest) =>
      dataService.updateUserPreferences(preferences),
    {
      ...options,
      onSuccess: (data, ...args) => {
        queryClient.setQueryData<t.TUser>([QueryKeys.user], (user) =>
          user
            ? {
                ...user,
                personalization: {
                  ...user.personalization,
                  ...data.preferences,
                },
              }
            : user,
        );
        options?.onSuccess?.(data, ...args);
      },
    },
  );
};

export const useRequestEmailChangeMutation = (
  options?: t.MutationOptions<t.TEmailChangeResponse, t.TRequestEmailChange>,
): UseMutationResult<t.TEmailChangeResponse, unknown, t.TRequestEmailChange, unknown> => {
  return useMutation({
    mutationFn: (payload: t.TRequestEmailChange) => dataService.requestEmailChange(payload),
    ...(options ?? {}),
  });
};

export const useConfirmEmailChangeMutation = (
  options?: t.MutationOptions<t.TEmailChangeResponse, t.TConfirmEmailChange>,
): UseMutationResult<t.TEmailChangeResponse, unknown, t.TConfirmEmailChange, unknown> => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (payload: t.TConfirmEmailChange) => dataService.confirmEmailChange(payload),
    ...(options ?? {}),
    onSuccess: (...args) => {
      queryClient.invalidateQueries([QueryKeys.user]);
      options?.onSuccess?.(...args);
    },
  });
};

export const useEnableTwoFactorMutation = (): UseMutationResult<
  t.TEnable2FAResponse,
  unknown,
  t.TEnable2FARequest | undefined,
  unknown
> => {
  const queryClient = useQueryClient();
  return useMutation((payload?: t.TEnable2FARequest) => dataService.enableTwoFactor(payload), {
    onSuccess: (data) => {
      queryClient.setQueryData([QueryKeys.user, '2fa'], data);
    },
  });
};

export const useVerifyTwoFactorMutation = (): UseMutationResult<
  t.TVerify2FAResponse,
  unknown,
  t.TVerify2FARequest,
  unknown
> => {
  const queryClient = useQueryClient();
  return useMutation((payload: t.TVerify2FARequest) => dataService.verifyTwoFactor(payload), {
    onSuccess: (data) => {
      queryClient.setQueryData([QueryKeys.user, '2fa'], data);
    },
  });
};

export const useConfirmTwoFactorMutation = (): UseMutationResult<
  t.TConfirm2FAResponse,
  unknown,
  t.TVerify2FARequest,
  unknown
> => {
  const queryClient = useQueryClient();
  return useMutation((payload: t.TVerify2FARequest) => dataService.confirmTwoFactor(payload), {
    onSuccess: (data) => {
      queryClient.setQueryData([QueryKeys.user, '2fa'], data);
      /** Enrollment retired the bearer this tab held; adopt the session minted in its place. */
      if (data?.token) {
        request.dispatchTokenUpdatedEvent(data.token);
      }
    },
  });
};

export const useDisableTwoFactorMutation = (): UseMutationResult<
  t.TDisable2FAResponse,
  unknown,
  t.TDisable2FARequest | undefined,
  unknown
> => {
  const queryClient = useQueryClient();
  return useMutation((payload?: t.TDisable2FARequest) => dataService.disableTwoFactor(payload), {
    onSuccess: () => {
      queryClient.setQueryData([QueryKeys.user, '2fa'], null);
    },
  });
};

export const useRegenerateBackupCodesMutation = (): UseMutationResult<
  t.TRegenerateBackupCodesResponse,
  unknown,
  t.TRegenerateBackupCodesRequest | undefined,
  unknown
> => {
  const queryClient = useQueryClient();
  return useMutation(
    (payload?: t.TRegenerateBackupCodesRequest) => dataService.regenerateBackupCodes(payload),
    {
      onSuccess: (data) => {
        queryClient.setQueryData([QueryKeys.user, '2fa', 'backup'], data);
      },
    },
  );
};

export const useVerifyTwoFactorTempMutation = (
  options?: t.MutationOptions<t.TVerify2FATempResponse, t.TVerify2FATempRequest, unknown, unknown>,
): UseMutationResult<t.TVerify2FATempResponse, unknown, t.TVerify2FATempRequest, unknown> => {
  const queryClient = useQueryClient();
  return useMutation(
    (payload: t.TVerify2FATempRequest) => dataService.verifyTwoFactorTemp(payload),
    {
      ...(options || {}),
      onSuccess: (data, ...args) => {
        queryClient.setQueryData([QueryKeys.user, '2fa'], data);
        options?.onSuccess?.(data, ...args);
      },
    },
  );
};

/* passkeys */
export const useRegisterPasskeyMutation = (): UseMutationResult<
  t.TPasskeyResponse,
  unknown,
  t.TVerifyPasskeyRegistrationRequest,
  unknown
> => {
  const queryClient = useQueryClient();
  return useMutation(
    [MutationKeys.registerPasskey],
    (payload: t.TVerifyPasskeyRegistrationRequest) =>
      dataService.verifyPasskeyRegistration(payload),
    {
      onSuccess: () => {
        queryClient.invalidateQueries([QueryKeys.passkeys]);
      },
    },
  );
};

export const useRenamePasskeyMutation = (): UseMutationResult<
  t.TPasskeyResponse,
  unknown,
  t.TRenamePasskeyRequest,
  unknown
> => {
  const queryClient = useQueryClient();
  return useMutation(
    [MutationKeys.renamePasskey],
    (payload: t.TRenamePasskeyRequest) => dataService.renamePasskey(payload),
    {
      onSuccess: () => {
        queryClient.invalidateQueries([QueryKeys.passkeys]);
      },
    },
  );
};

export const useDeletePasskeyMutation = (): UseMutationResult<
  { message: string },
  unknown,
  t.TDeletePasskeyRequest,
  unknown
> => {
  const queryClient = useQueryClient();
  return useMutation(
    [MutationKeys.deletePasskey],
    (payload: t.TDeletePasskeyRequest) => dataService.deletePasskey(payload),
    {
      onSuccess: () => {
        queryClient.invalidateQueries([QueryKeys.passkeys]);
      },
    },
  );
};
export const useEnableTwoFactorSetupMutation = (): UseMutationResult<
  t.TEnable2FAResponse,
  unknown,
  t.TEnable2FASetupRequest,
  unknown
> => useMutation((payload: t.TEnable2FASetupRequest) => dataService.enableTwoFactorSetup(payload));

export const useConfirmTwoFactorSetupMutation = (): UseMutationResult<
  t.TConfirm2FASetupResponse,
  unknown,
  t.TConfirm2FASetupRequest,
  unknown
> =>
  useMutation((payload: t.TConfirm2FASetupRequest) => dataService.confirmTwoFactorSetup(payload));

export const useAcknowledgeTwoFactorSetupMutation = (): UseMutationResult<
  t.TAcknowledge2FASetupResponse,
  unknown,
  t.TAcknowledge2FASetupRequest,
  unknown
> =>
  useMutation((payload: t.TAcknowledge2FASetupRequest) =>
    dataService.acknowledgeTwoFactorSetup(payload),
  );

export const useFinalizeTwoFactorSetupMutation = (): UseMutationResult<
  t.TFinalize2FASetupResponse,
  unknown,
  t.TFinalize2FASetupRequest,
  unknown
> =>
  useMutation((payload: t.TFinalize2FASetupRequest) => dataService.finalizeTwoFactorSetup(payload));

export const useCancelTwoFactorSetupMutation = (): UseMutationResult<
  t.TCancel2FASetupResponse,
  unknown,
  t.TCancel2FASetupRequest,
  unknown
> =>
  useMutation([MutationKeys.cancelTwoFactorSetup], (payload: t.TCancel2FASetupRequest) =>
    dataService.cancelTwoFactorSetup(payload),
  );
