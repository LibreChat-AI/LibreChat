import {
  useRef,
  useMemo,
  useState,
  useEffect,
  useContext,
  useCallback,
  createContext,
} from 'react';
import { RESET } from 'jotai/utils';
import debounce from 'lodash/debounce';
import { getDefaultStore } from 'jotai';
import { useNavigate } from 'react-router-dom';
import { useToastContext } from '@librechat/client';
import { useQueryClient } from '@tanstack/react-query';
import { useRecoilState, useSetRecoilState } from 'recoil';
import {
  request,
  apiBaseUrl,
  ErrorTypes,
  dataService,
  SystemRoles,
  setTokenHeader,
  isSystemRoleName,
  buildLoginRedirectUrl,
  clearTwoFactorSetupToken,
  persistTwoFactorSetupToken,
  TWO_FACTOR_FEDERATED_LOGIN_BLOCKED_CODE,
} from 'librechat-data-provider';
import type * as t from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { ClearSessionOptions } from './Auth/useClearSessionState';
import {
  isLoginRoute,
  isSafeRedirect,
  isLogoutPending,
  markLogoutPending,
  clearLogoutPending,
  retryLogout,
  waitForLogoutRetry,
  withBasePath,
  isInstallResume,
  setTTSCacheOwner,
  claimLocalStorage,
  getPostLoginRedirect,
  clearPostLoginRedirect,
  persistRedirectToSession,
  openFileDeletionRetention,
  isRequiredTwoFactorSetupRoute,
  isLocalStorageOwnedByAnotherUser,
} from '~/utils';
import {
  useGetRole,
  useGetUserQuery,
  useLoginUserMutation,
  setPullRequestSessionOwner,
  useLogoutUserMutation,
  useRefreshTokenMutation,
} from '~/data-provider';
import { useClearSessionState, hasOutlivedWrites } from './Auth/useClearSessionState';
import { resetCodeApprovalPreferenceAtom } from './Agents/codeApprovalPreference';
import { TAuthConfig, TUserContext, TAuthContext, TResError } from '~/common';
import { isPublicRoute, appBasePath } from '~/Providers/themeCache';
import { resetDraftsAtom } from '~/store/drafts';
import { mcpPinnedAtom } from '~/store/mcp';
import Retry from '~/components/Auth/Retry';
import useLocalize from './useLocalize';
import useTimeout from './useTimeout';
import store from '~/store';

const AuthContext = (import.meta.hot?.data?.__AuthContext ??
  createContext<TAuthContext | undefined>(undefined)) as React.Context<TAuthContext | undefined>;
if (import.meta.hot) {
  import.meta.hot.data.__AuthContext = AuthContext;
}

/** What is not saved or sent of an artifact or image edit is for the person who made it. */
const dropDrafts = (): void => getDefaultStore().set(resetDraftsAtom);
const retryPendingLogout = (): void => retryLogout((signal) => dataService.logout({ signal }));
/** The share page recovers a 401 without a bearer; a pending logout must stop that refresh. */
request.setLogoutPendingCheck(isLogoutPending);
/** `document.prerendering` is not yet part of TypeScript's DOM types. */
const isPrerendering = (): boolean =>
  (document as Document & { prerendering?: boolean }).prerendering === true;
/**
 * Only recognized codes override the HTTP status used by the login error translation.
 */
const getLoginErrorText = (error: TResError): string | undefined => {
  const code = error?.response?.data?.code;
  return code === ErrorTypes.AUTH_CROSS_ORIGIN || code === TWO_FACTOR_FEDERATED_LOGIN_BLOCKED_CODE
    ? code
    : error?.message;
};

const useAuthRoles = (isAuthenticated: boolean, userRoleName: string) => {
  const isCustomRole = isAuthenticated && !!userRoleName && !isSystemRoleName(userRoleName);
  const { data: userRole = null } = useGetRole(SystemRoles.USER, {
    enabled: !!(isAuthenticated && userRoleName),
  });
  const { data: adminRole = null } = useGetRole(SystemRoles.ADMIN, {
    enabled: isAuthenticated && userRoleName === SystemRoles.ADMIN,
  });
  const { data: customRole = null } = useGetRole(isCustomRole ? userRoleName : '_', {
    enabled: isCustomRole,
  });
  return { userRole, adminRole, customRole, isCustomRole };
};

const RoleQueryPriority = ({
  isAuthenticated,
  userRoleName,
}: {
  isAuthenticated: boolean;
  userRoleName: string;
}) => {
  useAuthRoles(isAuthenticated, userRoleName);
  return null;
};

const AuthContextProvider = ({
  authConfig,
  children,
}: {
  authConfig?: TAuthConfig;
  children: ReactNode;
}) => {
  const isExternalRedirectRef = useRef(false);
  const logoutRetriedRef = useRef(false);
  const prerenderRefreshDeferredRef = useRef(false);
  const sessionActiveRef = useRef(false);
  /** Set by "Sign in again". It keeps silent refresh stopped where the logout mark cannot be
   * stored (blocked storage); a completed login clears it with the mark. */
  const signInRequiredRef = useRef(false);
  const [user, setUser] = useRecoilState(store.user);
  const logoutRedirectRef = useRef<string | undefined>(undefined);
  const [token, setToken] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(false);
  const [isAuthReady, setIsAuthReady] = useState<boolean>(authConfig?.test === true);
  /** True while the server cannot check the session; protected routes show Retry. Each
   * provider owns its flag, so a route with its own provider does not show another's Retry. */
  const [unavailable, setUnavailable] = useState<boolean>(false);
  const setQueriesEnabled = useSetRecoilState<boolean>(store.queriesEnabled);
  const localize = useLocalize();
  const { showToast } = useToastContext();

  const userRoleName = user?.role ?? '';
  const { userRole, adminRole, customRole, isCustomRole } = useAuthRoles(
    isAuthenticated,
    userRoleName,
  );

  const navigate = useNavigate();
  const clearConversations = store.useClearConvoState();
  const clearSessionState = useClearSessionState();
  const queryClient = useQueryClient();

  /** Ends the session in the browser; Retry belongs to the session that is ending. */
  const endSession = useCallback(
    (options?: ClearSessionOptions) => {
      sessionActiveRef.current = false;
      clearSessionState(options);
      setUnavailable(false);
    },
    [clearSessionState],
  );

  /** Called where the server has just named the account, before anything reads its choices. A token
   * update only repeats the user this tab already shows, so it never claims the storage. The
   * refresh answer can carry the account's `_id` without the `id` a login answer has. */
  const claimStorage = useCallback(
    (account?: Partial<Pick<t.TUser, 'id'>> & { _id?: string }) => {
      if (!claimLocalStorage(account?.id ?? account?._id)) {
        return;
      }
      getDefaultStore().set(resetCodeApprovalPreferenceAtom);
      getDefaultStore().set(mcpPinnedAtom, RESET);
      /** A conversation still in memory would be written straight back to storage. */
      void clearConversations();
    },
    [clearConversations],
  );

  const setUserContext = useMemo(
    () =>
      debounce((userContext: TUserContext) => {
        const { token, isAuthenticated, user, redirect } = userContext;
        const logoutRedirect = logoutRedirectRef.current;
        logoutRedirectRef.current = undefined;

        /** Callers resolve the post-login destination, so it is consumed exactly once per sign-in. */
        const finalRedirect =
          logoutRedirect ?? (redirect && isSafeRedirect(redirect) ? redirect : null);

        /** A password sign-in and a silent refresh both sign in here. */
        if (isAuthenticated && hasOutlivedWrites(queryClient)) {
          window.location.replace(withBasePath(finalRedirect ?? '/c/new'));
          return;
        }
        setUser(user);
        setToken(token);
        setTokenHeader(token);
        setIsAuthenticated(isAuthenticated);
        setIsAuthReady(true);

        if (isAuthenticated) {
          sessionActiveRef.current = true;
          request.setAuthSessionIdentity(user, token);
          /** Cleared in the same render that signs in: clearing it earlier lets an auth guard
           * see a ready, signed-out session and redirect to login while Retry recovers. */
          setUnavailable(false);
          setQueriesEnabled(true);
          /** A different account signing in without a logout must not inherit cached audio. */
          setTTSCacheOwner(user?.id);
          setPullRequestSessionOwner(user?.id);
          /**
           * Any accepted full-auth response supersedes a staged enrollment, whichever path minted
           * it. The setup endpoints trust the stored bearer independently of the session, so a
           * token left behind here would let this user finish the previous one's enrollment.
           */
          clearTwoFactorSetupToken();
          /** The clear on the way out latches retention shut so a DELETE that settles afterwards
           * cannot write the departing account's payload back in. This is the only place that
           * knows a new session exists to reopen it for. */
          openFileDeletionRetention();
        } else if (sessionActiveRef.current) {
          /** Cleanup still queued from a failed delete belongs to the account that uploaded
           * those files, and losing the session passes through here every way it can happen: the
           * explicit logout, a silent refresh that comes back empty, and a failed user query.
           * Carrying the queue across would retry it under whoever signs in next, which the
           * ownership check rejects forever instead of cleaning anything up. */
          endSession({
            keepQueriesEnabled: authConfig?.optional === true && finalRedirect == null,
          });
        }

        if (finalRedirect == null) {
          return;
        }

        navigate(finalRedirect, { replace: true });
      }, 50),
    [authConfig?.optional, queryClient, navigate, setUser, setQueriesEnabled, endSession],
  );
  const setErrorAfterTimeout = useCallback(
    (error: string | number | boolean | null) => setError(error as string | undefined),
    [],
  );
  const doSetError = useTimeout({ callback: setErrorAfterTimeout });

  const { mutate: loginMutate } = useLoginUserMutation({
    onSuccess: (data: t.TLoginResponse) => {
      request.advanceAuthGeneration();
      const { user, token, twoFAPending, twoFASetupRequired, tempToken } = data;
      /**
       * A sign-in supersedes whatever enrollment the tab was holding. An abandoned setup token
       * outlives the screen that staged it, so leaving it here would let the next visitor to the
       * setup route finish the previous user's enrollment and take the tab as them.
       */
      clearTwoFactorSetupToken();
      if (twoFASetupRequired || twoFAPending) {
        const redirectTo = new URLSearchParams(window.location.search).get('redirect_to');
        if (redirectTo) {
          persistRedirectToSession(redirectTo);
        }
      }
      if (twoFASetupRequired) {
        persistTwoFactorSetupToken(tempToken ?? '');
        navigate('/login/2fa/setup', { replace: true });
        return;
      }
      if (twoFAPending) {
        navigate(`/login/2fa?tempToken=${tempToken}`, { replace: true });
        return;
      }
      /** Only now has the server issued new session cookies; a challenge or a failure did not. */
      clearLogoutPending();
      signInRequiredRef.current = false;
      setError(undefined);
      claimStorage(user);
      request.setAuthSessionIdentity(user, token);
      const redirect =
        getPostLoginRedirect(new URLSearchParams(window.location.search)) ?? '/c/new';
      setUserContext({ token, isAuthenticated: true, user, redirect });
    },
    onError: (error: TResError | unknown) => {
      clearTwoFactorSetupToken();
      doSetError(getLoginErrorText(error as TResError));
      // Preserve a valid redirect_to across login failures so the deep link survives retries.
      // Cannot use buildLoginRedirectUrl() here: it reads the current pathname (already /login)
      // and would return plain /login, dropping the redirect_to destination.
      const redirectTo = new URLSearchParams(window.location.search).get('redirect_to');
      const loginPath =
        redirectTo && isSafeRedirect(redirectTo)
          ? `/login?redirect_to=${encodeURIComponent(redirectTo)}`
          : '/login';
      navigate(loginPath, { replace: true });
    },
  });
  const { mutate: logoutMutate } = useLogoutUserMutation({
    onSuccess: (data) => {
      clearLogoutPending();
      if (data.redirect) {
        /** data.redirect is the IdP's end_session_endpoint URL: an absolute URL generated
         * server-side from trusted IdP metadata (not user input), so isSafeRedirect is bypassed.
         * setUserContext is debounced (50ms) and won't fire before page unload, so clear the
         * axios Authorization header and deletion state synchronously to prevent in-flight requests. */
        isExternalRedirectRef.current = true;
        setTokenHeader(undefined);
        endSession();
        window.location.replace(data.redirect);
        return;
      }
      /** Logout removes every query, so the page still mounted refetches before the debounced
       * sign-out applies. A bearer left in place sends those requests as the ended session, and
       * their 401s would start a refresh that fails and reloads into login. */
      setTokenHeader(undefined);
      endSession();
      setUserContext({
        token: undefined,
        isAuthenticated: false,
        user: undefined,
        redirect: '/login',
      });
    },
    onError: (error) => {
      /** The refresh cookie may have survived; keep this browser signed out until it is gone. */
      markLogoutPending();
      endSession();
      doSetError((error as Error).message);
      setUserContext({
        token: undefined,
        isAuthenticated: false,
        user: undefined,
        redirect: '/login',
      });
    },
  });
  const refreshToken = useRefreshTokenMutation();

  const logout = useCallback(
    (redirect?: string) => {
      clearPostLoginRedirect();
      clearTwoFactorSetupToken();
      if (redirect) {
        logoutRedirectRef.current = redirect;
      }
      logoutMutate(undefined);
    },
    [logoutMutate],
  );

  const completeAuthentication = useCallback(
    (authenticatedToken: string, authenticatedUser: t.TUser) => {
      setUserContext.cancel();
      const nextUserId = authenticatedUser.id ?? (authenticatedUser as { _id?: string })._id;
      clearSessionState({
        nextUserId,
        preserveAccountSettings: !isLocalStorageOwnedByAnotherUser(nextUserId),
      });
      const redirect =
        getPostLoginRedirect(new URLSearchParams(window.location.search)) ?? '/c/new';
      /** The enrollment credential has done its job; do not leave it live in the tab. */
      clearTwoFactorSetupToken();
      clearLogoutPending();
      signInRequiredRef.current = false;
      claimStorage(authenticatedUser);
      request.setAuthSessionIdentity(authenticatedUser, authenticatedToken);
      if (hasOutlivedWrites(queryClient)) {
        window.location.replace(withBasePath(redirect));
        return;
      }
      sessionActiveRef.current = true;
      setUser(authenticatedUser);
      setToken(authenticatedToken);
      setTokenHeader(authenticatedToken);
      setIsAuthenticated(true);
      setIsAuthReady(true);
      setQueriesEnabled(true);
      setUnavailable(false);
      openFileDeletionRetention();
      navigate(redirect, { replace: true });
    },
    [
      queryClient,
      clearSessionState,
      navigate,
      setQueriesEnabled,
      setUser,
      setUserContext,
      claimStorage,
    ],
  );

  /**
   * The enrollment hand-off normally replaces the document, which discards the session it is
   * redirecting away from. Where session storage is blocked it has to keep the document instead,
   * so this provider stays mounted and that session survives: the user query stays enabled and
   * navigates to the login page the moment it fails, taking the user off the very screen the
   * server is demanding they complete. Land on the state a replaced document would have left, and
   * leave the setup token alone, since the in-memory mirror is then its only copy.
   */
  const clearAuthenticationForRedirect = useCallback(
    (options?: ClearSessionOptions) => {
      setUserContext.cancel();
      endSession({ preserveAccountSettings: true, ...options });
      // A bearer left by another provider can trigger a refresh after this tab signs out.
      setTokenHeader(undefined);
      setUser(undefined);
      setToken(undefined);
      setIsAuthenticated(false);
    },
    [setUser, setUserContext, endSession],
  );

  /** Ends the session in the browser and opens login without waiting for the session service.
   * The refresh cookie can still be valid, so the browser stays signed out until the logout
   * answers: a response clears the session cookies in the browser, and a request that gets no
   * response keeps the mark, so a reload does not sign the previous account back in. Where
   * storage refuses writes there is no mark, and only the current page stays signed out. A
   * sign-in waits for the logout. */
  const signInAgain = useCallback(() => {
    /** A Retry that succeeded just before this click queued a sign-in; it must not run after. */
    setUserContext.cancel();
    signInRequiredRef.current = true;
    markLogoutPending();
    logoutRetriedRef.current = true;
    retryPendingLogout();
    clearAuthenticationForRedirect();
    setIsAuthReady(true);
    navigate(buildLoginRedirectUrl());
  }, [setUserContext, clearAuthenticationForRedirect, navigate]);

  const userQuery = useGetUserQuery({ enabled: !!(token ?? '') });

  /** Returns the wait for a logout retry in flight, so the form stays submitting until then. */
  const login = useCallback(
    (data: t.TLoginUser): void | Promise<void> => {
      const wait = waitForLogoutRetry();
      if (!wait) {
        loginMutate(data);
        return;
      }
      return wait.then(() => loginMutate(data));
    },
    [loginMutate],
  );

  const silentRefresh = useCallback(() => {
    if (authConfig?.test === true) {
      return;
    }
    if (isExternalRedirectRef.current || signInRequiredRef.current) {
      return;
    }
    /** A prerendered page can be discarded without ever being shown. Refreshing from it rotates
     * the session for a page the user never sees, and the browser aborts the request mid-flight. */
    if (isPrerendering()) {
      if (!prerenderRefreshDeferredRef.current) {
        prerenderRefreshDeferredRef.current = true;
        document.addEventListener('prerenderingchange', () => silentRefresh(), { once: true });
      }
      return;
    }
    /** A failed logout may have left the refresh cookie behind: refreshing would sign the account
     * back in, so the browser stays signed out and the logout is retried once per load. The check
     * also drops a mark that a later sign-in replaced, and then the refresh runs. */
    if (isLogoutPending()) {
      if (!logoutRetriedRef.current) {
        logoutRetriedRef.current = true;
        retryPendingLogout();
      }
      endSession({
        keepQueriesEnabled: authConfig?.optional === true,
        preserveAccountSettings: true,
      });
      setIsAuthReady(true);
      if (isRequiredTwoFactorSetupRoute()) {
        return;
      }
      /** On a login route, buildLoginRedirectUrl() returns plain /login and would drop the
       * page's redirect_to; the user is already where they need to be. */
      if (authConfig?.optional !== true && !isLoginRoute()) {
        navigate(buildLoginRedirectUrl());
      }
      return;
    }
    const refreshGeneration = request.getAuthGeneration();
    refreshToken.mutate(undefined, {
      onSuccess: (data: t.TRefreshTokenResponse | undefined) => {
        if (isExternalRedirectRef.current) {
          return;
        }
        if (request.getAuthGeneration() !== refreshGeneration) {
          return;
        }
        const { user, token = '', twoFASetupRequired, tempToken } = data ?? {};
        if (twoFASetupRequired && tempToken) {
          setUnavailable(false);
          persistTwoFactorSetupToken(tempToken);
          /**
           * Already on the setup route, reached by an enforcement redirect that parked the
           * destination in the query. Replacing the route again would drop that query, and the
           * route itself is not a safe redirect to bank, so enrollment would end at `/c/new`.
           */
          if (isRequiredTwoFactorSetupRoute()) {
            return;
          }
          const baseUrl = apiBaseUrl();
          const rawPath = window.location.pathname;
          const strippedPath =
            baseUrl && (rawPath === baseUrl || rawPath.startsWith(baseUrl + '/'))
              ? rawPath.slice(baseUrl.length) || '/'
              : rawPath;
          const currentUrl = `${strippedPath}${window.location.search}${window.location.hash}`;
          persistRedirectToSession(currentUrl);
          navigate('/login/2fa/setup', { replace: true });
          return;
        }
        if (token) {
          if (request.rejectIfSessionIdentityMismatch(data, token)) {
            return;
          }
          claimStorage(user);
          request.setAuthSessionIdentity(user, token);
          const baseUrl = apiBaseUrl();
          const rawPath = window.location.pathname;
          const strippedPath =
            baseUrl && (rawPath === baseUrl || rawPath.startsWith(baseUrl + '/'))
              ? rawPath.slice(baseUrl.length) || '/'
              : rawPath;
          const currentUrl = `${strippedPath}${window.location.search}`;
          const fallbackRedirect = isSafeRedirect(currentUrl) ? currentUrl : '/c/new';
          const redirect =
            getPostLoginRedirect(new URLSearchParams(window.location.search)) ?? fallbackRedirect;
          if (redirect !== currentUrl && isInstallResume(redirect)) {
            window.location.replace(withBasePath(redirect));
            return;
          }
          setUserContext({ user, token, isAuthenticated: true, redirect });
          return;
        }
        console.log('Token is not present. User is not authenticated.');
        endSession({
          keepQueriesEnabled: authConfig?.optional === true,
          preserveAccountSettings: true,
        });
        setIsAuthReady(true);
        if (authConfig?.test === true) {
          return;
        }
        if (isRequiredTwoFactorSetupRoute()) {
          return;
        }
        if (authConfig?.optional !== true) {
          navigate(buildLoginRedirectUrl());
        }
      },
      onError: (error) => {
        if (isExternalRedirectRef.current) {
          return;
        }
        if (request.getAuthGeneration() !== refreshGeneration) {
          return;
        }
        /** A refresh 401 can reach here marked unavailable when the interceptor's own retry
         * refresh could not run the check; the status alone would read it as a denial. */
        if (
          request.isAuthSessionUnavailableError(error) ||
          request.classifyRefreshFailure(error) === 'unavailable'
        ) {
          console.log('refreshToken mutation error (session check unavailable):', error);
          setUnavailable(true);
          /** Protected routes show Retry instead of children; public routes still need auth to
           * settle. */
          setIsAuthReady(true);
          return;
        }
        console.log('refreshToken mutation error:', error);
        endSession({
          keepQueriesEnabled: authConfig?.optional === true,
          preserveAccountSettings: true,
        });
        setIsAuthReady(true);
        if (authConfig?.test === true) {
          return;
        }
        if (isRequiredTwoFactorSetupRoute()) {
          return;
        }
        if (authConfig?.optional !== true) {
          navigate(buildLoginRedirectUrl());
        }
      },
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- deps are stable at mount; adding refreshToken causes infinite re-fire
  }, []);

  useEffect(() => {
    if (isExternalRedirectRef.current) {
      return;
    }
    if (userQuery.data) {
      setUser(userQuery.data);
      request.setAuthSessionIdentity(userQuery.data);
    } else if (userQuery.isError) {
      if (request.isAuthSessionUnavailableError(userQuery.error)) {
        setUnavailable(true);
        setIsAuthReady(true);
      } else {
        signInRequiredRef.current = true;
        clearAuthenticationForRedirect({
          keepQueriesEnabled: authConfig?.optional === true,
          preserveAccountSettings: true,
        });
        doSetError((userQuery.error as Error).message);
        setIsAuthReady(true);
        if (authConfig?.optional !== true) {
          navigate(buildLoginRedirectUrl(), { replace: true });
        }
      }
    }
    if (error != null && error && isAuthenticated) {
      doSetError(undefined);
    }
    if (token == null || !token || !isAuthenticated) {
      silentRefresh();
    }
    /** `doSetError` is `useTimeout`'s inner closure, rebuilt every render, and this effect calls
     * `silentRefresh`: depending on it would re-fire the refresh mutation on every render. */
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    token,
    isAuthenticated,
    userQuery.data,
    userQuery.isError,
    userQuery.error,
    error,
    setUser,
    navigate,
    silentRefresh,
    setUserContext,
    doSetError,
    endSession,
  ]);

  useEffect(() => {
    const handleTokenUpdate = (event: CustomEvent<string>) => {
      console.log('tokenUpdated event received event');
      setUserContext({
        token: event.detail,
        isAuthenticated: true,
        user: user,
      });
    };

    window.addEventListener('tokenUpdated', handleTokenUpdate as EventListener);

    return () => {
      window.removeEventListener('tokenUpdated', handleTokenUpdate as EventListener);
    };
  }, [setUserContext, user]);

  useEffect(() => {
    const handleAuthRedirect = (event: CustomEvent<{ inDocument?: boolean }>) => {
      /** The session is over, also if the browser is told to stay on the page. */
      dropDrafts();
      if (event.detail?.inDocument !== true) {
        return;
      }
      clearAuthenticationForRedirect();
    };

    window.addEventListener('authRedirectStarted', handleAuthRedirect as EventListener);

    return () => {
      window.removeEventListener('authRedirectStarted', handleAuthRedirect as EventListener);
    };
  }, [clearAuthenticationForRedirect]);

  useEffect(() => {
    const handleSessionMismatch = () => {
      isExternalRedirectRef.current = true;
      setUserContext.cancel();
      const currentUserId = user?.id ?? (user as { _id?: string } | undefined)?._id;
      endSession({ preserveStorage: isLocalStorageOwnedByAnotherUser(currentUserId) });
      setUser(undefined);
      setToken(undefined);
      setIsAuthenticated(false);
    };

    window.addEventListener('authSessionMismatch', handleSessionMismatch);

    return () => {
      window.removeEventListener('authSessionMismatch', handleSessionMismatch);
    };
  }, [endSession, setUser, setUserContext, user]);

  useEffect(() => {
    const handleAuthUnavailable = () => {
      showToast({
        message: localize('com_auth_session_check_unavailable_toast'),
        status: 'warning',
      });
    };

    window.addEventListener('authSessionUnavailable', handleAuthUnavailable);

    return () => {
      window.removeEventListener('authSessionUnavailable', handleAuthUnavailable);
    };
  }, [localize, showToast]);

  const memoedValue = useMemo(
    () => ({
      user,
      token,
      error,
      login,
      logout,
      completeAuthentication,
      setError,
      roles: {
        [SystemRoles.USER]: userRole,
        [SystemRoles.ADMIN]: adminRole,
        ...(isCustomRole && customRole ? { [userRoleName]: customRole } : {}),
      },
      isAuthenticated,
      isAuthReady,
    }),

    [
      user,
      error,
      isAuthenticated,
      isAuthReady,
      token,
      userRole,
      adminRole,
      isCustomRole,
      userRoleName,
      customRole,
      login,
      logout,
      completeAuthentication,
    ],
  );

  const blocksAuthenticatedContent =
    unavailable &&
    !isAuthenticated &&
    authConfig?.optional !== true &&
    authConfig?.test !== true &&
    !isPublicRoute(window.location.pathname, appBasePath());

  return (
    <AuthContext.Provider value={memoedValue}>
      {/* Query subscriptions commit child-first; enqueue permissions before descendant discovery. */}
      <RoleQueryPriority isAuthenticated={isAuthenticated} userRoleName={userRoleName} />
      {blocksAuthenticatedContent ? (
        <Retry
          onRetry={silentRefresh}
          onSignInAgain={signInAgain}
          /* A successful check keeps Retry disabled until the debounced sign-in applies it. */
          isRetrying={refreshToken.isLoading || refreshToken.isSuccess}
        />
      ) : (
        children
      )}
    </AuthContext.Provider>
  );
};

const useAuthContext = () => {
  const context = useContext(AuthContext);

  if (context === undefined) {
    throw new Error('useAuthContext should be used inside AuthProvider');
  }

  return context;
};

export { AuthContextProvider, useAuthContext, AuthContext };
